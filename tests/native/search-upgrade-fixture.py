"""Prepare v9 with the frozen generator, or read-only verify an actual native v10 upgrade.

No native app is launched. The prepare phase never applies migration 10.
Run prepare only outside another agent's native timing interval.
"""
import argparse
import hashlib
import importlib.util
import json
from pathlib import Path
import re
import sqlite3
import sys

REPO=Path(__file__).resolve().parents[2]
MARKER=b'PebbleNote native validation\n'
HOTKEY_ADDITIONS={'shortcut.flyout':'"Ctrl+Alt+Shift+F8"','shortcut.newNote':'"Ctrl+Alt+Shift+F9"','shortcut.toggleNotes':'"Ctrl+Alt+Shift+F10"'}

def sha(file):
    return hashlib.sha256(file.read_bytes()).hexdigest()

def absolute_unredirected(value):
    path=Path(value)
    assert path.is_absolute()
    assert path.resolve()==path
    for parent in [path,*path.parents]:
        if parent.exists():
            stat=parent.lstat()
            assert not parent.is_symlink() and not(getattr(stat,'st_file_attributes',0)&0x400)
    return path

def checked_path(value,root):
    path=absolute_unredirected(value)
    assert path.is_relative_to(root) and path!=root
    return path

def source_inputs(source,expected_manifest_sha,version,include_generator=False):
    assert re.fullmatch(r'[a-f0-9]{64}',expected_manifest_sha)
    manifest_path=source/'source-snapshot.json'
    assert sha(manifest_path)==expected_manifest_sha
    manifest=json.loads(manifest_path.read_text(encoding='utf-8'))
    entries={row['path']:row for row in manifest['files']}
    migrations=sorted((source/'src-tauri/src/db/migrations').glob('*.sql'))
    assert len(migrations)==version
    assert [int(file.name[:4]) for file in migrations]==list(range(1,version+1))
    names=(['tests/native/performance-fixture.py'] if include_generator else [])+[str(file.relative_to(source)).replace('\\','/') for file in migrations]
    files=[]
    for name in names:
        digest=sha(source/name)
        assert digest==entries[name]['sha256']
        files.append({'path':str(source/name),'sha256':digest})
    return {'manifest':str(manifest_path),'manifestSha256':expected_manifest_sha,'files':files}

def schema(conn):
    # Preserve case/spacing inside SQL literals; these are the exact same migration inputs.
    return [[kind,name,table,sql] for kind,name,table,sql in conn.execute("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name")]

def inspect(profile):
    assert (profile/'.pebblenote-validation').read_bytes()==MARKER
    fixture=json.loads((profile/'performance-fixture.json').read_text(encoding='utf-8'))
    assert fixture['synthetic'] and fixture['clips']==10000 and fixture['notes']==10000 and fixture['visibleNotes']==0
    assert Path(fixture['profileRoot'])==profile and Path(fixture['dataDir'])==profile/'appdata/PebbleNote'
    db=checked_path(str(profile/'appdata/PebbleNote/pebblenote.db'),profile)
    conn=sqlite3.connect(db.as_uri()+'?mode=ro',uri=True)
    conn.execute('PRAGMA query_only=ON')
    conn.execute('BEGIN')
    tables={}
    for table in ['clips','notes','note_blobs']:
        columns=[row[1] for row in conn.execute(f'PRAGMA table_info({table})')]
        digest=hashlib.sha256(json.dumps(columns,separators=(',',':')).encode('utf-8'))
        count=0
        for row in conn.execute(f'SELECT * FROM {table} ORDER BY 1,2'):
            digest.update(json.dumps(row,ensure_ascii=False,separators=(',',':')).encode('utf-8'))
            digest.update(b'\n')
            count+=1
        tables[table]={'columns':columns,'rows':count,'allStoredValuesSha256':digest.hexdigest()}
    settings=dict(conn.execute('SELECT key,value FROM settings ORDER BY key'))
    health={'schema':conn.execute('PRAGMA user_version').fetchone()[0],
        'integrity':[row[0] for row in conn.execute('PRAGMA integrity_check')],
        'foreignKeyViolations':list(conn.execute('PRAGMA foreign_key_check')),
        'clipOrderIndex':[list(row) for row in conn.execute("SELECT name,desc FROM pragma_index_xinfo('clips_recent') WHERE key=1 ORDER BY seqno")],
        'visibleNotes':conn.execute('SELECT count(*) FROM notes WHERE visible=1').fetchone()[0]}
    fts={}
    for table in ['clips','notes']:
        for query in ['token009999','Project meeting','日本語']:
            fts[table+':'+query]=[row[0] for row in conn.execute(f'SELECT rowid FROM {table}_fts WHERE {table}_fts MATCH ? ORDER BY rowid',(query,))]
    actual_schema=schema(conn)
    conn.rollback()
    conn.close()
    assert health['integrity']==['ok'] and health['foreignKeyViolations']==[] and health['visibleNotes']==0
    assert tables['clips']['rows']==10000 and tables['notes']['rows']==10000 and tables['note_blobs']['rows']==0
    return {'profile':str(profile),'fixture':fixture,'database':str(db),'tables':tables,'settings':settings,'health':health,'fts':fts,'schemaObjects':actual_schema,'readOnlyInspection':True}

def prepare(profile,historical_source,expected_manifest_sha):
    assert not profile.exists(),'Only a new synthetic profile may be generated'
    inputs=source_inputs(historical_source,expected_manifest_sha,9,include_generator=True)
    generator=historical_source/'tests/native/performance-fixture.py'
    spec=importlib.util.spec_from_file_location('frozen_v9_performance_fixture',generator)
    module=importlib.util.module_from_spec(spec)
    sys.dont_write_bytecode=True
    spec.loader.exec_module(module)
    generated=module.create(profile,'large')
    assert generated['databaseSchema']==9
    result=inspect(profile)
    assert result['health']['schema']==9
    assert result['health']['clipOrderIndex']==[['pinned',1],['last_used_at',1]]
    result['generation']=inputs
    result['databaseSha256BeforeLaunch']=sha(profile/'appdata/PebbleNote/pebblenote.db')
    result['scope']='Fresh actual v9 fixture generated from pinned historical source; no migration10 or native execution has occurred.'
    return result

def verify(profile,before_path,expected_before_sha,current_source,expected_manifest_sha):
    assert re.fullmatch(r'[a-f0-9]{64}',expected_before_sha)
    assert sha(before_path)==expected_before_sha,'Before evidence differs from the separately pinned preparation hash'
    inputs=source_inputs(current_source,expected_manifest_sha,10)
    before=json.loads(before_path.read_text(encoding='utf-8'))
    assert before['profile']==str(profile) and before['health']['schema']==9
    result=inspect(profile)
    assert result['health']['schema']==10
    assert result['health']['clipOrderIndex']==[['pinned',1],['last_used_at',1],['id',1]]
    assert result['tables']==before['tables'],'Every stored clip/note/blob column, including timestamps, must be unchanged'
    assert result['fts']==before['fts'],'FTS rowid results changed'
    for key,value in before['settings'].items():
        assert result['settings'].get(key)==value,('Existing setting changed',key)
    additions={key:value for key,value in result['settings'].items() if key not in before['settings']}
    for key,value in HOTKEY_ADDITIONS.items():
        if key not in before['settings']:
            assert additions.get(key)==value
    geometry={key:value for key,value in additions.items() if key in ['flyout_size','flyout_pos']}
    assert set(additions)<=set(HOTKEY_ADDITIONS)|set(geometry),additions
    for key,value in geometry.items():
        coordinates=json.loads(value)
        assert len(coordinates)==2 and all(isinstance(item,(int,float)) for item in coordinates)
        if key=='flyout_size':
            assert all(0<item<32768 for item in coordinates)
        else:
            assert all(-(2**31)<=item<2**31 for item in coordinates)
    migrations=sorted((current_source/'src-tauri/src/db/migrations').glob('*.sql'))
    assert len(migrations)==10
    canonical=sqlite3.connect(':memory:')
    for migration in migrations:
        canonical.executescript(migration.read_text(encoding='utf-8'))
    assert result['schemaObjects']==schema(canonical),'Migrated schema is not canonical fresh v10'
    canonical.close()
    result.update({'scope':'Read-only comparison of a pinned v9 before record with current v10 storage. This helper does not establish which executable applied the migration; native launch/EXE/PID/search/normal-quit evidence must be linked separately.',
        'beforeEvidence':str(before_path),'beforeEvidenceSha256':sha(before_path),'allStoredUserValuesPreserved':True,'existingSettingsPreserved':True,
        'newValidationHotkeys':{key:value for key,value in additions.items() if key in HOTKEY_ADDITIONS},
        'newFlyoutGeometrySettings':geometry,'settingAdditionScope':'Known validation hotkeys and native flyout geometry writes are recorded separately; every pre-existing raw setting value must remain identical.',
        'canonicalV10Schema':True,'ftsResultsPreserved':True,
        'canonicalMigrationInputs':inputs})
    return result

if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('mode',choices=['prepare','verify'])
    parser.add_argument('--profile-root',required=True)
    parser.add_argument('--before')
    parser.add_argument('--expected-before-sha256',help='Pin recorded separately at prepare time (verify only)')
    parser.add_argument('--historical-source',help='Pinned source snapshot containing exactly migrations1..9 (prepare only)')
    parser.add_argument('--current-source',help='Pinned build source snapshot containing exactly migrations1..10 (verify only)')
    parser.add_argument('--expected-source-manifest-sha256',required=True)
    parser.add_argument('--output',required=True)
    args=parser.parse_args()
    profile=checked_path(args.profile_root,REPO/'test-results/native')
    output=Path(args.output)
    assert output.is_absolute() and not output.exists()
    allowed_output_root=REPO/'docs/evidence' if output.is_relative_to(REPO/'docs/evidence') else REPO/'test-results'
    output=checked_path(str(output),allowed_output_root)
    assert output.parent.exists()
    if args.mode=='prepare':
        assert args.historical_source and not args.before and not args.expected_before_sha256 and not args.current_source
        result=prepare(profile,absolute_unredirected(args.historical_source),args.expected_source_manifest_sha256)
    else:
        assert args.before and args.expected_before_sha256 and args.current_source and not args.historical_source
        result=verify(profile,checked_path(args.before,REPO/'test-results'),args.expected_before_sha256,absolute_unredirected(args.current_source),args.expected_source_manifest_sha256)
    result['helper']={'path':str(Path(__file__).resolve()),'sha256':sha(Path(__file__).resolve())}
    with output.open('x',encoding='utf-8',newline='\n') as stream:
        json.dump(result,stream,ensure_ascii=False,indent=2)
        stream.write('\n')
    print(json.dumps({'output':str(output),'sha256':sha(output),'schema':result['health']['schema'],'clips':result['tables']['clips']['rows'],'notes':result['tables']['notes']['rows'],'mode':args.mode}))
