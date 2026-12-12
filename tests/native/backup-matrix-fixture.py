"""Prepare/inspect one new synthetic current-schema backup profile; never launch an app.

Create: python tests/native/backup-matrix-fixture.py --profile-root ABS_NEW_PROFILE
Inspect only: python tests/native/backup-matrix-fixture.py --inspect ABS_PROFILE
The native runner calls inspect before mutation. Native dialogs, ZIP and restore-stage
interruptions are exercised separately, outside this DB backup matrix.
"""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import re
import sqlite3
import struct
import tempfile
import time
import zlib

REPO = Path(__file__).resolve().parents[2]
# Current schema = number of migrations, so the fixture follows new migrations (PRD-0.2 A-10).
LATEST = len(list((REPO / "src-tauri/src/db/migrations").glob("*.sql")))
MARKER = b"PebbleNote native validation\n"


def allowed(profile: Path) -> Path:
    assert profile.is_absolute(), "An explicit absolute synthetic profile path is required"
    profile = profile.absolute()
    assert profile.is_relative_to(REPO / "test-results") or profile.is_relative_to(Path(tempfile.gettempdir()).resolve())
    assert profile != REPO / "test-results" and profile != Path(tempfile.gettempdir()).resolve()
    for ancestor in [profile, *profile.parents]:
        if ancestor.exists():
            stat = ancestor.lstat()
            assert not ancestor.is_symlink() and not (getattr(stat, "st_file_attributes", 0) & 0x400), "No redirected profile ancestor"
    assert profile.resolve() == profile
    return profile


def sha(file: Path) -> str:
    return hashlib.sha256(file.read_bytes()).hexdigest()


def checked(file: Path, directory=False) -> Path:
    stat = file.lstat()
    assert not file.is_symlink() and not (getattr(stat, "st_file_attributes", 0) & 0x400), "No redirected fixture entry"
    assert file.resolve() == file
    assert (file.is_dir() if directory else file.is_file())
    return file


def write_json(file: Path, value):
    with file.open("x", encoding="utf-8", newline="\n") as stream:
        json.dump(value, stream, ensure_ascii=False, indent=2)
        stream.write("\n")


def png(color):
    width, height = 32, 24
    rgba = bytes(color) * width * height
    def chunk(kind, body):
        return struct.pack(">I", len(body)) + kind + body + struct.pack(">I", zlib.crc32(kind + body) & 0xFFFFFFFF)
    scanlines = b"".join(b"\0" + rgba[y * width * 4:(y + 1) * width * 4] for y in range(height))
    encoded = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0))
    encoded += chunk(b"IDAT", zlib.compress(scanlines)) + chunk(b"IEND", b"")
    return hashlib.sha256(struct.pack("<II", width, height) + rgba).hexdigest(), encoded


def settings(hashes, legacy):
    result = {"autostart": False, "max_items": 0, "retention_days": 0, "capture_images": True,
        "excluded_apps": [], "language": "en", "theme": "fluent" if legacy else "paper",
        "mode": "dark" if legacy else "light", "font_size": 14 if legacy else 18,
        "default_note_color": "green" if legacy else "#13579B",
        "default_note_transparent": False, "note_title_always_visible": not legacy,
        "default_note_bg": {"hash": hashes[1], "tint": 54, "blur": False, "pos": 2},
        "default_note_bg_choices": hashes, "note_backgrounds": hashes}
    if not legacy:
        result["default_note_opacity"] = 37
    return result


def expected_settings(stored):
    return {"language": stored["language"], "theme": stored["theme"], "mode": stored["mode"],
        "fontSize": stored["font_size"], "defaultNoteColor": stored["default_note_color"],
        "defaultNoteTransparent": stored["default_note_transparent"],
        "defaultNoteOpacity": stored.get("default_note_opacity", 100),
        "noteTitleAlwaysVisible": stored["note_title_always_visible"],
        "defaultNoteBg": stored["default_note_bg"], "defaultNoteBgChoices": stored["default_note_bg_choices"]}


def create_database(file, version, hashes, legacy=False, label=None):
    conn = sqlite3.connect(file)
    for current, migration in enumerate(sorted((REPO / "src-tauri/src/db/migrations").glob("*.sql"))[:version], 1):
        conn.executescript(migration.read_text(encoding="utf-8"))
        conn.execute(f"PRAGMA user_version={current}")
    now = int(time.time() * 1000)
    label = label or ('schema-six' if legacy else 'current')
    notes = []
    for index in range(2):
        id = index + 1
        body = f"Synthetic {label} backup body {id}; no user data."
        title = f"Synthetic {'legacy' if legacy else label} backup note {id}"
        url = f"http://mmblob.localhost/orig/{hashes[index]}"
        doc = json.dumps({"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":body}]},{"type":"image","attrs":{"src":url}}]},separators=(",",":"))
        markdown = body + f"\n\n![]({url})"
        color = "pink" if legacy else ("#13579B" if index == 0 else "blue")
        opacity = 100 if legacy else (37 if index == 0 else 0)
        transparent = bool(index == 1)
        conn.execute("INSERT INTO notes(id,doc,content_text,title,content_md,color,visible,created_at,updated_at,x,y,w,h,z,bg_hash,bg_tint,bg_blur,bg_pos,bg_choices,bg_transparent) VALUES(?,?,?,?,?,?,0,?,?,?,?,?,?,?,?,?,?,?,?,?)",(id,doc,body,title,markdown,color,now,now,40+index*280,40,260,240,index,hashes[1],54,0,2,json.dumps(hashes),int(transparent)))
        if version >= 7:
            conn.execute("UPDATE notes SET bg_opacity=? WHERE id=?",(opacity,id))
        conn.execute("INSERT INTO note_blobs(note_id,blob_hash) VALUES (?,?)",(id,hashes[index]))
        notes.append({"id":id,"doc":doc,"contentText":body,"title":title,"contentMd":markdown,"color":color,
            "images":[hashes[index]],"bgHash":hashes[1],"bgTint":54,"bgBlur":False,"bgPos":2,
            "bgChoices":hashes,"bgTransparent":transparent,"bgOpacity":opacity,"deletedAt":None})
    stored = settings(hashes,legacy)
    for key,value in stored.items():
        conn.execute("INSERT OR REPLACE INTO settings VALUES (?,?)",(key,json.dumps(value)))
    clips = []
    if label == 'schema-nine':
        # Real searchable v9 rows exercise pins, tied timestamps, and OCR after restore.
        for id,kind,text,ocr,pinned,at in [
            (7,'text','schema-nine searchable first',None,True,10),
            (13,'text',None,'schema-nine searchable OCR',False,20),
            (21,'code','schema-nine searchable final',None,False,20),
        ]:
            size=len((text or ocr).encode('utf-8'))
            conn.execute('INSERT INTO clips(id,kind,text,ocr_text,byte_size,hash,pinned,created_at,last_used_at) VALUES(?,?,?,?,?,?,?,?,?)',
                (id,kind,text,ocr,size,f'schema-nine-{id}',int(pinned),at,at))
            clips.append({'id':id,'kind':kind,'preview':text,'blobHash':None,'width':None,'height':None,
                'isCapture':False,'originUrl':None,'sourceExe':None,'sourceTitle':None,'pinned':pinned,
                'copyCount':1,'useCount':0,'byteSize':size,'createdAt':at,'lastUsedAt':at,'hasHtml':False})
        # This response is the current product's post-restore oracle, not the old
        # schema's display policy. Pins remain stored but do not outrank newer clips.
        clips.sort(key=lambda clip:(clip['lastUsedAt'],clip['id']),reverse=True)
    conn.commit()
    assert conn.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
    assert conn.execute("PRAGMA foreign_key_check").fetchall() == []
    conn.close()
    return {"notes":notes,"settings":expected_settings(stored),"clips":clips}


def create(profile):
    profile = allowed(profile)
    assert not profile.exists(), "A new profile path is required; no existing data is opened"
    profile.mkdir(parents=True)
    (profile / ".pebblenote-validation").write_bytes(MARKER)
    (profile / "webview").mkdir()
    data = profile / "appdata/PebbleNote"
    data.mkdir(parents=True)
    for name in ["blobs","thumbs","previews","backups","logs"]:
        (data / name).mkdir()
    images=[]
    for color in [(220,40,80,255),(20,140,220,255)]:
        hash,encoded=png(color)
        file=data/'blobs'/hash[:2]/f'{hash}.png'
        file.parent.mkdir(exist_ok=True)
        file.write_bytes(encoded)
        images.append({"hash":hash,"relativePath":str(file.relative_to(data)).replace('\\','/'),"fileSha256":sha(file),"width":32,"height":24})
    hashes=[image['hash'] for image in images]
    initial=create_database(data/'pebblenote.db',LATEST,hashes)
    old=data/'backups/fixture-schema6.db'
    legacy=create_database(old,6,hashes,True)
    prior=data/'backups/fixture-schema9.db'
    previous=create_database(prior,9,hashes,label='schema-nine')
    corrupt=data/'backups/fixture-corrupt.db'
    corrupt.write_bytes(b'Not a SQLite database. Synthetic BK09 corruption fixture.\n')
    future=data/f'backups/fixture-schema{LATEST+1}.db'
    with sqlite3.connect((data/'pebblenote.db').as_uri()+'?mode=ro',uri=True) as source,sqlite3.connect(future) as target:
        source.backup(target)
        target.execute(f'PRAGMA user_version={LATEST+1}')
        target.commit()
    manifest={"schemaVersion":1,"synthetic":True,"purpose":"BK09 native DB backup matrix only","profileRoot":str(profile),"dataDir":str(data),"databaseSchema":LATEST,"notes":2,"clips":0,"visibleNotes":0,"images":images,"initial":initial,"legacyMigratedExpected":legacy,"previousMigratedExpected":previous,
        "candidates":{"corrupt":{"name":corrupt.name,"sha256":sha(corrupt)},"future":{"name":future.name,"schemaVersion":LATEST+1,"sha256":sha(future)},"legacy":{"name":old.name,"schemaVersion":6,"sha256":sha(old)},"previous":{"name":prior.name,"schemaVersion":9,"sha256":sha(prior)}},
        "limitations":["Native file dialogs, missing-image confirmation and ZIP roundtrip are outside this matrix.","Restore-stage interruption/restart is covered by a separate runner, not this matrix.","Small synthetic PNG originals only, no GIF or maximum-size image claim.",f"Legacy cases cover schemas 6 and 9 to {LATEST}; not every historical schema."]}
    write_json(profile/'backup-matrix-fixture.json',manifest)
    return inspect(profile)


def inspect(profile):
    profile=allowed(profile)
    assert checked(profile/'.pebblenote-validation').read_bytes()==MARKER
    for child in [profile/'appdata',profile/'webview',profile/'appdata/PebbleNote',profile/'appdata/PebbleNote/backups',profile/'appdata/PebbleNote/blobs']:
        checked(child, directory=True)
    manifest_file=checked(profile/'backup-matrix-fixture.json')
    manifest=json.loads(manifest_file.read_text(encoding='utf-8'))
    assert manifest['schemaVersion']==1 and manifest['synthetic'] is True and manifest['databaseSchema']==LATEST and manifest['notes']==2 and manifest['clips']==0 and manifest['visibleNotes']==0
    assert Path(manifest['profileRoot'])==profile
    data=profile/'appdata/PebbleNote'
    assert Path(manifest['dataDir'])==data
    checked(data/'pebblenote.db')
    candidate_names={'corrupt':'fixture-corrupt.db','future':f'fixture-schema{LATEST+1}.db','legacy':'fixture-schema6.db','previous':'fixture-schema9.db'}
    assert set(manifest['candidates'])==set(candidate_names)
    for key,value in manifest['candidates'].items():
        assert value['name']==candidate_names[key]
        file=checked(data/'backups'/value['name'])
        assert re.fullmatch(r'[a-f0-9]{64}',value['sha256']) and sha(file)==value['sha256']
        if key == 'previous':
            with sqlite3.connect(file.as_uri()+'?mode=ro',uri=True) as candidate:
                assert candidate.execute('PRAGMA user_version').fetchone()[0] == 9
                assert list(candidate.execute("SELECT name,desc FROM pragma_index_xinfo('clips_recent') WHERE key=1 ORDER BY seqno")) == [('pinned',1),('last_used_at',1)]
                assert candidate.execute('SELECT count(*) FROM clips').fetchone()[0] == 3
                assert candidate.execute("SELECT count(*) FROM clips_fts WHERE clips_fts MATCH 'searchable'").fetchone()[0] == 3
                # Historical source remains v9 with its old pin-first index/policy.
                # The current post-restore IPC order is independently recorded above.
                assert [row[0] for row in candidate.execute('SELECT id FROM clips ORDER BY pinned DESC,last_used_at DESC,id DESC')] == [7,21,13]
                assert [clip['id'] for clip in manifest['previousMigratedExpected']['clips']] == [21,13,7]
            assert sha(file)==value['sha256'], 'Read-only historical inspection must not change the source'
    assert len(manifest['images'])==2 and len({image['hash'] for image in manifest['images']})==2
    for image in manifest['images']:
        assert re.fullmatch(r'[a-f0-9]{64}',image['hash']) and re.fullmatch(r'[a-f0-9]{64}',image['fileSha256'])
        shard=checked(data/'blobs'/image['hash'][:2], directory=True)
        file=checked(shard/f"{image['hash']}.png")
        assert file.relative_to(data).as_posix()==image['relativePath'] and sha(file)==image['fileSha256']
    with sqlite3.connect((data/'pebblenote.db').as_uri()+'?mode=ro',uri=True) as conn:
        health={"schemaVersion":conn.execute('PRAGMA user_version').fetchone()[0],"integrity":[r[0] for r in conn.execute('PRAGMA integrity_check')],"foreignKeyViolations":conn.execute('PRAGMA foreign_key_check').fetchall(),"noteIds":[r[0] for r in conn.execute('SELECT id FROM notes ORDER BY id')],"clipCount":conn.execute('SELECT count(*) FROM clips').fetchone()[0],"visibleNoteCount":conn.execute('SELECT count(*) FROM notes WHERE visible=1').fetchone()[0]}
        assert health=={'schemaVersion':LATEST,'integrity':['ok'],'foreignKeyViolations':[],'noteIds':[1,2],'clipCount':0,'visibleNoteCount':0}
        assert conn.execute('SELECT count(*) FROM note_blobs').fetchone()[0]==2
    return {"manifest":manifest,"manifestSha256":sha(manifest_file),"databaseHealth":health,"readOnlyInspection":True,"nativeExecuted":False}


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    mode=parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('--profile-root',type=Path)
    mode.add_argument('--inspect',type=Path)
    args=parser.parse_args()
    print(json.dumps(inspect(args.inspect) if args.inspect else create(args.profile_root),ensure_ascii=True))
