"""Create a new isolated synthetic profile for native IME/accessibility checks.

The destination must be new or empty. This script never reads a user profile and
must run before the validation application launches against the destination.
"""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import sqlite3
import time

ROOT = Path(__file__).resolve().parents[2]
SEARCH_TEXT = "ㅎ 하 한 한글 g gk gks に にほ にほん 日本 n ni nih niho nihon 你 你好 nihao"


def create(profile_root: Path) -> dict:
    profile_root = profile_root.resolve()
    if profile_root.exists() and any(profile_root.iterdir()):
        raise ValueError("Native UI fixture requires a new or completely empty profile")
    profile_root.mkdir(parents=True, exist_ok=True)
    (profile_root / ".pebblenote-validation").write_bytes(b"PebbleNote native validation\n")
    (profile_root / "webview").mkdir()
    data_dir = profile_root / "appdata" / "PebbleNote"
    data_dir.mkdir(parents=True)
    for name in ("blobs", "thumbs", "previews", "backups", "logs"):
        (data_dir / name).mkdir()
    database = data_dir / "pebblenote.db"
    conn = sqlite3.connect(database)
    migrations = sorted((ROOT / "src-tauri" / "src" / "db" / "migrations").glob("*.sql"))
    for version, migration in enumerate(migrations, 1):
        conn.executescript(migration.read_text(encoding="utf-8"))
        conn.execute(f"PRAGMA user_version={version}")
    now = int(time.time() * 1000)
    clip = conn.execute(
        "INSERT INTO clips(kind,text,byte_size,hash,source_exe,source_title,created_at,last_used_at) VALUES('text',?,?,?,?,?,?,?)",
        (SEARCH_TEXT, len(SEARCH_TEXT.encode("utf-8")), "t:" + hashlib.sha256(SEARCH_TEXT.encode("utf-8")).hexdigest(),
         "native-accessibility-fixture.exe", "Synthetic IME search match", now, now),
    ).lastrowid
    second_text = SEARCH_TEXT + " [second matching clip]"
    second_clip = conn.execute(
        "INSERT INTO clips(kind,text,byte_size,hash,source_exe,source_title,created_at,last_used_at) VALUES('text',?,?,?,?,?,?,?)",
        (second_text, len(second_text.encode("utf-8")), "t:" + hashlib.sha256(second_text.encode("utf-8")).hexdigest(),
         "native-accessibility-fixture.exe", "Synthetic IME second match", now - 1, now - 1),
    ).lastrowid
    note_ids = []
    for index, title in enumerate(("Native IME title fixture", "Native close persistence fixture")):
        body = "Synthetic native validation text. No user data."
        doc = json.dumps({"type": "doc", "content": [{"type": "paragraph", "content": [{"type": "text", "text": body}]}]}, separators=(",", ":"))
        note_ids.append(conn.execute(
            "INSERT INTO notes(doc,content_text,title,content_md,color,visible,created_at,updated_at,x,y,w,h,z) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (doc, body, title, body, "yellow", 0, now + index, now + index, 80 + index * 300, 90, 380, 420, index),
        ).lastrowid)
    settings = {"autostart": False, "max_items": 0, "retention_days": 0, "capture_images": True,
                "excluded_apps": [], "language": "en", "theme": "fluent", "mode": "light", "font_size": 13}
    for key, value in settings.items():
        conn.execute("INSERT OR REPLACE INTO settings VALUES (?,?)", (key, json.dumps(value)))
    conn.commit()
    integrity = conn.execute("PRAGMA integrity_check").fetchone()[0]
    conn.close()
    manifest = {"schemaVersion": 1, "synthetic": True, "profileRoot": str(profile_root), "dataDir": str(data_dir),
                "createdAt": now, "databaseSchema": len(migrations), "integrityCheck": integrity,
                "clips": 2, "notes": 2, "visibleNotes": 0, "imeSearchClipId": clip, "imeSearchSecondClipId": second_clip,
                "imeSearchText": SEARCH_TEXT, "imeTitleNoteId": note_ids[0], "closePersistenceNoteId": note_ids[1],
                "clipboardTouched": False, "launchRequired": True,
                "note": "Two matches retained during Korean/Japanese/Chinese composition to detect accidental list navigation as well as paste shortcuts."}
    (profile_root / "accessibility-fixture.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return manifest


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--profile-root", type=Path, required=True)
    args = parser.parse_args()
    print(json.dumps(create(args.profile_root), ensure_ascii=True))
