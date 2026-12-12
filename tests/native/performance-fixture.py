"""Generate fresh synthetic native profiles; never open an existing application database."""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import sqlite3
import struct
import time
import zlib

ROOT = Path(__file__).resolve().parents[2]
SCENARIOS = {
    "empty": (0, 0, 0),
    "ten-notes": (0, 10, 10),
    "large": (10_000, 10_000, 0),
    "large-ten-notes": (10_000, 10_000, 10),
}


def png_chunk(kind: bytes, body: bytes) -> bytes:
    return struct.pack(">I", len(body)) + kind + body + struct.pack(">I", zlib.crc32(kind + body) & 0xFFFFFFFF)


def image_fixtures(folder: Path) -> dict:
    width, height = 1920, 1080
    rgba = bytearray(width * height * 4)
    for y in range(height):
        for x in range(width):
            at = (y * width + x) * 4
            rgba[at:at + 4] = bytes(((x * 13 + y * 7) & 255, (x * 5 + y * 11) & 255, (x ^ y) & 255, 255))
    lines = b"".join(b"\x00" + rgba[y * width * 4:(y + 1) * width * 4] for y in range(height))
    png = b"\x89PNG\r\n\x1a\n" + png_chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0))
    png += png_chunk(b"IDAT", zlib.compress(lines, 6)) + png_chunk(b"IEND", b"")
    dib = bytearray(struct.pack("<IiiHHIIiiII", 40, width, height, 1, 32, 0, len(rgba), 0, 0, 0, 0))
    for y in range(height - 1, -1, -1):
        row = rgba[y * width * 4:(y + 1) * width * 4]
        for x in range(0, len(row), 4):
            dib.extend((row[x + 2], row[x + 1], row[x], row[x + 3]))
    (folder / "capture-1080p.png").write_bytes(png)
    (folder / "capture-1080p.dib").write_bytes(dib)
    pixel_hash = hashlib.sha256(struct.pack("<II", width, height) + rgba).hexdigest()
    return {"width": width, "height": height, "rgbaBytes": len(rgba), "pngBytes": len(png), "dibBytes": len(dib), "pixelHash": pixel_hash}


def create(profile_root: Path, scenario: str) -> dict:
    profile_root = profile_root.resolve()
    # The runner/launcher may precreate an empty directory, but existing data is never
    # replaced or inspected. A fresh path is required for every fixture scenario.
    if profile_root.exists() and any(profile_root.iterdir()):
        raise ValueError("Fixture profile must be new or completely empty")
    profile_root.mkdir(parents=True, exist_ok=True)
    (profile_root / ".pebblenote-validation").write_bytes(b"PebbleNote native validation\n")
    (profile_root / "webview").mkdir()
    data_dir = profile_root / "appdata" / "PebbleNote"
    data_dir.mkdir(parents=True)
    for name in ("blobs", "thumbs", "previews", "backups", "logs"):
        (data_dir / name).mkdir()
    fixtures = profile_root / "fixtures"
    fixtures.mkdir()
    clips_count, notes_count, visible_count = SCENARIOS[scenario]
    database = data_dir / "pebblenote.db"
    conn = sqlite3.connect(database)
    migrations = sorted((ROOT / "src-tauri" / "src" / "db" / "migrations").glob("*.sql"))
    for version, migration in enumerate(migrations, 1):
        conn.executescript(migration.read_text(encoding="utf-8"))
        conn.execute(f"PRAGMA user_version={version}")
    now = int(time.time() * 1000)
    minimum_body_bytes = None
    maximum_body_bytes = 0
    maximum_document_bytes = 0
    for i in range(max(clips_count, notes_count)):
        body = f"Native validation token{i:06d} category{i % 100:02d} Project meeting 회의 日本語 中文\n" + "Synthetic memo body; 사용자 자료 아님. " * 32
        doc = json.dumps({"type": "doc", "content": [{"type": "paragraph", "content": [{"type": "text", "text": body}]}]}, ensure_ascii=False, separators=(",", ":"))
        size = len(body.encode("utf-8"))
        minimum_body_bytes = size if minimum_body_bytes is None else min(minimum_body_bytes, size)
        maximum_body_bytes = max(maximum_body_bytes, size)
        maximum_document_bytes = max(maximum_document_bytes, len(doc.encode("utf-8")))
        at = now + i
        if i < clips_count:
            conn.execute("INSERT INTO clips(kind,text,byte_size,hash,source_exe,source_title,created_at,last_used_at) VALUES('text',?,?,?,?,?,?,?)", (
                body, size, "t:" + hashlib.sha256(body.strip().encode("utf-8")).hexdigest(), "native-fixture.exe", f"Synthetic category{i % 100:02d}", at, at))
        if i < notes_count:
            conn.execute("INSERT INTO notes(doc,content_text,title,content_md,color,visible,created_at,updated_at,x,y,w,h,z) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)", (
                doc, body, f"Synthetic note {i:06d}", body, "yellow", int(i < visible_count), at, at,
                30 + (i % 5) * 275, 30 + (i // 5 % 2) * 255, 260, 240, i))
    for key, value in {"autostart": False, "max_items": 0, "retention_days": 0, "capture_images": True, "excluded_apps": [], "language": "en", "theme": "fluent", "mode": "light", "font_size": 13}.items():
        conn.execute("INSERT OR REPLACE INTO settings VALUES (?,?)", (key, json.dumps(value)))
    conn.commit()
    integrity = conn.execute("PRAGMA integrity_check").fetchone()[0]
    conn.close()
    text = "PebbleNote native validation synthetic clipboard text. 한글 日本語 中文."
    (fixtures / "capture-text.txt").write_text(text, encoding="utf-8")
    large_text = text + "\n" + "x" * (65_536 - len((text + "\n").encode("utf-8")))
    (fixtures / "capture-text-64k.txt").write_text(large_text, encoding="utf-8", newline="\n")
    image = image_fixtures(fixtures)
    manifest = {
        "schemaVersion": 1, "synthetic": True, "scenario": scenario, "profileRoot": str(profile_root),
        "dataDir": str(data_dir), "createdAt": now, "databaseSchema": len(migrations), "integrityCheck": integrity,
        "clips": clips_count, "notes": notes_count, "visibleNotes": visible_count,
        "minimumBodyUtf8Bytes": minimum_body_bytes, "maximumBodyUtf8Bytes": maximum_body_bytes,
        "maximumDocumentUtf8Bytes": maximum_document_bytes, "noteImageCount": 0,
        "captureImage": image,
        "files": [{"name": p.name, "bytes": p.stat().st_size, "sha256": hashlib.sha256(p.read_bytes()).hexdigest()} for p in sorted(fixtures.iterdir())],
        "cacheCondition": "fresh profile; OS file cache not flushed; no ANALYZE",
    }
    (profile_root / "performance-fixture.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    return manifest


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--profile-root", type=Path, required=True)
    parser.add_argument("--scenario", choices=SCENARIOS, default="empty")
    args = parser.parse_args()
    print(json.dumps(create(args.profile_root, args.scenario), ensure_ascii=False))
