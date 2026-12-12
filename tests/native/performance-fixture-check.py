"""Read-only validation of profiles made by performance-fixture.py, before app launch."""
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


def check(folder: Path) -> dict:
    folder = folder.resolve()
    assert (folder / ".pebblenote-validation").read_bytes() == b"PebbleNote native validation\n"
    manifest = json.loads((folder / "performance-fixture.json").read_text(encoding="utf-8"))
    assert manifest["synthetic"] is True and Path(manifest["profileRoot"]).resolve() == folder
    data = Path(manifest["dataDir"]).resolve()
    assert data.is_relative_to(folder)
    files = []
    for expected in manifest["files"]:
        file = (folder / "fixtures" / expected["name"]).resolve()
        assert file.is_relative_to(folder / "fixtures")
        content = file.read_bytes()
        assert len(content) == expected["bytes"]
        assert hashlib.sha256(content).hexdigest() == expected["sha256"]
        files.append({"name": file.name, "bytes": len(content), "sha256": expected["sha256"]})
    assert len((folder / "fixtures/capture-text-64k.txt").read_bytes()) == 65_536
    for name in ("capture-text.txt", "capture-text-64k.txt"):
        (folder / "fixtures" / name).read_text(encoding="utf-8", errors="strict")

    # Independently unpack the generated PNG/DIB and compare their pixel identity
    # with the production imaging::pixel_hash dimensions + RGBA representation.
    png = (folder / "fixtures/capture-1080p.png").read_bytes()
    assert png[:8] == b"\x89PNG\r\n\x1a\n"
    cursor, compressed, dimensions = 8, bytearray(), None
    while cursor < len(png):
        size = struct.unpack_from(">I", png, cursor)[0]
        kind, body = png[cursor + 4:cursor + 8], png[cursor + 8:cursor + 8 + size]
        assert zlib.crc32(kind + body) & 0xFFFFFFFF == struct.unpack_from(">I", png, cursor + 8 + size)[0]
        if kind == b"IHDR":
            width, height, depth, color, compression, filtering, interlace = struct.unpack(">IIBBBBB", body)
            assert (depth, color, compression, filtering, interlace) == (8, 6, 0, 0, 0)
            dimensions = width, height
        elif kind == b"IDAT":
            compressed.extend(body)
        cursor += size + 12
    assert dimensions == (1920, 1080)
    raw = zlib.decompress(compressed)
    width, height = dimensions
    assert len(raw) == height * (width * 4 + 1)
    rgba = bytearray()
    for y in range(height):
        row = raw[y * (width * 4 + 1):(y + 1) * (width * 4 + 1)]
        assert row[0] == 0
        rgba.extend(row[1:])
    dib = (folder / "fixtures/capture-1080p.dib").read_bytes()
    assert struct.unpack_from("<IiiHHIIiiII", dib) == (40, width, height, 1, 32, 0, width * height * 4, 0, 0, 0, 0)
    assert len(dib) == 40 + len(rgba)
    for y in range(height):
        png_row = rgba[y * width * 4:(y + 1) * width * 4]
        dib_row = dib[40 + (height - y - 1) * width * 4:40 + (height - y) * width * 4]
        assert png_row[0::4] == dib_row[2::4] and png_row[1::4] == dib_row[1::4]
        assert png_row[2::4] == dib_row[0::4] and png_row[3::4] == dib_row[3::4]
    pixel_hash = hashlib.sha256(struct.pack("<II", width, height) + rgba).hexdigest()
    assert pixel_hash == manifest["captureImage"]["pixelHash"]

    conn = sqlite3.connect((data / "pebblenote.db").as_uri() + "?mode=ro", uri=True)
    try:
        assert conn.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
        assert conn.execute("PRAGMA user_version").fetchone()[0] == manifest["databaseSchema"]
        checks = {}
        for table in ("clips", "notes"):
            actual = conn.execute(f"SELECT count(*) FROM {table}").fetchone()[0]
            assert actual == manifest[table]
            for query in ("Project meeting", "\u65E5\u672C\u8A9E"):
                hits = conn.execute(f"SELECT count(*) FROM {table}_fts WHERE {table}_fts MATCH ?", (query,)).fetchone()[0]
                assert hits == actual
                checks[f"{table}:{query}"] = hits
            # Production uses LIKE for short (<3-character) terms because trigram
            # MATCH cannot emit a token for a two-character Korean search.
            body_column = "text" if table == "clips" else "content_text"
            hits = conn.execute(f"SELECT count(*) FROM {table} WHERE {body_column} LIKE ?", ("%\uD68C\uC758%",)).fetchone()[0]
            assert hits == actual
            checks[f"{table}:two_character_like"] = hits
            if actual >= 10_000:
                hits = conn.execute(f"SELECT count(*) FROM {table}_fts WHERE {table}_fts MATCH 'token009999'").fetchone()[0]
                assert hits == 1
                checks[f"{table}:token009999"] = hits
        assert conn.execute("SELECT count(*) FROM notes WHERE visible=1").fetchone()[0] == manifest["visibleNotes"]
        for body, content_hash in conn.execute("SELECT text,hash FROM clips WHERE id IN (1,10000)"):
            assert content_hash == "t:" + hashlib.sha256(body.strip().encode("utf-8")).hexdigest()
        for document, body in conn.execute("SELECT doc,content_text FROM notes WHERE id IN (1,10000)"):
            assert json.loads(document)["content"][0]["content"][0]["text"] == body
        sizes = {"bodyUtf8Max": conn.execute("SELECT coalesce(max(length(cast(content_text AS BLOB))),0) FROM notes").fetchone()[0],
                 "documentUtf8Max": conn.execute("SELECT coalesce(max(length(cast(doc AS BLOB))),0) FROM notes").fetchone()[0]}
    finally:
        conn.close()
    return {"profileRoot": str(folder), "scenario": manifest["scenario"], "clips": manifest["clips"], "notes": manifest["notes"], "visibleNotes": manifest["visibleNotes"], "databaseSchema": manifest["databaseSchema"], "integrityCheck": "ok", "ftsHits": checks, "sizes": sizes, "files": files, "pixelHash": pixel_hash, "outcome": "pass_fixture_integrity_only"}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("profiles", type=Path, nargs="+")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    output = args.output.resolve()
    assert output.is_relative_to(ROOT / "docs/evidence")
    report = {"schemaVersion": 1, "epochMs": int(time.time() * 1000), "scope": "Read-only synthetic fixture validation; no Tauri process or clipboard performance measured", "profiles": [check(profile) for profile in args.profiles], "generatorSha256": hashlib.sha256((ROOT / "tests/native/performance-fixture.py").read_bytes()).hexdigest(), "migrations": [{"file": file.name, "sha256": hashlib.sha256(file.read_bytes()).hexdigest()} for file in sorted((ROOT / "src-tauri/src/db/migrations").glob("*.sql"))]}
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"output": str(output), "profiles": len(report["profiles"]), "outcome": "pass_fixture_integrity_only"}))
