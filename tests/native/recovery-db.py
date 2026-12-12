"""SQLite fault injection for a disposable native validation profile only."""
import json
from pathlib import Path
import sqlite3
import sys

profile = Path(sys.argv[1]).resolve(strict=True)
database = Path(sys.argv[2]).resolve(strict=True)
expected = profile / "appdata" / "PebbleNote" / "pebblenote.db"
if (profile / ".pebblenote-validation").read_text(encoding="utf-8") != "PebbleNote native validation\n":
    raise SystemExit("Refusing a profile without the native validation marker")
if database != expected or not database.is_file():
    raise SystemExit("Refusing a database outside the exact validation profile layout")

action = sys.argv[3]
conn = sqlite3.connect(database.as_uri() + "?mode=rw", uri=True, timeout=8)
conn.row_factory = sqlite3.Row
if action == "snapshot":
    result = {
        "notes": [dict(row) for row in conn.execute("SELECT * FROM notes ORDER BY id")],
        "noteBlobs": [dict(row) for row in conn.execute("SELECT * FROM note_blobs ORDER BY note_id,blob_hash")],
        "clipCount": conn.execute("SELECT count(*) FROM clips").fetchone()[0],
        "schemaVersion": conn.execute("PRAGMA user_version").fetchone()[0],
    }
    print(json.dumps(result, ensure_ascii=True))
elif action == "fail-save":
    note_id = int(sys.argv[4])
    conn.execute("DROP TRIGGER IF EXISTS ar01_native_fail_save")
    conn.execute(f"""CREATE TRIGGER ar01_native_fail_save BEFORE UPDATE OF doc,title ON notes
        WHEN old.id = {note_id} BEGIN SELECT RAISE(FAIL, 'ar01_native_injected_write_failure'); END""")
    conn.commit()
    print("{}")
elif action == "allow-save":
    conn.execute("DROP TRIGGER IF EXISTS ar01_native_fail_save")
    conn.commit()
    print("{}")
else:
    raise SystemExit("Unknown validation database action")
