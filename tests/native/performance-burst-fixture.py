"""Fresh synthetic 32 MP images + hidden-note fixture; never reads clipboard/user data."""
import argparse
import hashlib
import importlib.util
import json
from pathlib import Path
import sqlite3
import struct
import time
import zlib

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("native_fixture", HERE / "performance-fixture.py")
fixture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fixture)


def maximum_png(folder: Path, seed: int) -> dict:
    width, height = 8000, 4000
    # Repeated synthetic rows keep encoded input below 50 MiB while exercising
    # exactly 32,000,000 pixels / 128,000,000 decoded RGBA bytes per request.
    row = bytes(component for x in range(width) for component in
                ((x * 13 + seed) & 255, (x * 7 + seed * 17) & 255, (x ^ seed) & 255, 255))
    compressor = zlib.compressobj(6)
    encoded = bytearray()
    pixels = hashlib.sha256(struct.pack("<II", width, height))
    for _ in range(height):
        pixels.update(row)
        encoded.extend(compressor.compress(b"\x00" + row))
    encoded.extend(compressor.flush())
    png = b"\x89PNG\r\n\x1a\n" + fixture.png_chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0))
    png += fixture.png_chunk(b"IDAT", bytes(encoded)) + fixture.png_chunk(b"IEND", b"")
    assert len(png) <= 50 * 1024 * 1024
    target = folder / f"burst-32mp-{seed}.png"
    target.write_bytes(png)
    return {"file": str(target), "width": width, "height": height, "pixels": width * height,
            "rgbaBytes": width * height * 4, "encodedBytes": len(png),
            "sha256": hashlib.sha256(png).hexdigest(), "pixelHash": pixels.hexdigest()}


def create(profile: Path) -> dict:
    base = fixture.create(profile, "empty")
    profile = profile.resolve()
    body = "AR11 maximum input IPC synthetic fixture"
    doc = json.dumps({"type": "doc", "content": [{"type": "paragraph", "content": [{"type": "text", "text": body}]}]}, separators=(",", ":"))
    with sqlite3.connect(Path(base["dataDir"]) / "pebblenote.db") as conn:
        at = int(time.time() * 1000)
        conn.execute("INSERT INTO notes(doc,content_text,title,content_md,color,visible,created_at,updated_at,w,h) VALUES(?,?,?,?,?,0,?,?,260,240)",
                     (doc, body, "AR11 hidden burst fixture", body, "yellow", at, at))
        note_id = conn.execute("SELECT id FROM notes").fetchone()[0]
        assert conn.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
    base.update(scenario="burst", notes=1, minimumBodyUtf8Bytes=len(body.encode()), maximumBodyUtf8Bytes=len(body.encode()), maximumDocumentUtf8Bytes=len(doc.encode()))
    (profile / "performance-fixture.json").write_text(json.dumps(base, indent=2) + "\n", encoding="utf-8")
    report = {"schemaVersion": 1, "synthetic": True, "profileRoot": str(profile), "noteId": note_id,
              "images": [maximum_png(profile / "fixtures", seed) for seed in (1, 2)],
              "documentMaxBytes": 4 * 1024 * 1024,
              "scope": "32 MP decoded output boundary, not 50 MiB encoded input boundary; no clipboard usage"}
    (profile / "burst-fixture.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--profile-root", type=Path, required=True)
    print(json.dumps(create(parser.parse_args().profile_root)))
