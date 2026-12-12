"""Prepare empty schema-pinned diagnostic profiles. Does not launch an application."""
import argparse
import hashlib
import json
from pathlib import Path
import sqlite3

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
digest = lambda path: hashlib.sha256(path.read_bytes()).hexdigest()
parser = argparse.ArgumentParser()
parser.add_argument('--build-evidence', type=Path, required=True)
parser.add_argument('--root', type=Path, required=True)
parser.add_argument('--python', required=True)
parser.add_argument('--first-port', type=int, required=True)
args = parser.parse_args()
build = json.loads(args.build_evidence.read_text(encoding='utf-8-sig'))
manifest_path = Path(build['snapshotManifest'])
assert digest(manifest_path) == build['snapshotManifestSha256']
assert digest(Path(build['executable']['path'])) == build['executable']['sha256']
manifest = json.loads(manifest_path.read_text(encoding='utf-8'))
snapshot = Path(manifest['destination'])
migrations = [row for row in manifest['files'] if row['path'].startswith('src-tauri/src/db/migrations/') and row['path'].endswith('.sql')]
migrations.sort(key=lambda row: row['path'])
assert len(migrations) == 9, 'This diagnostic is explicitly bound to the schema9 build'
for row in migrations:
    assert digest(snapshot / row['path']) == row['sha256']
assert not args.root.exists(), 'New comparison root required'
assert 1024 < args.first_port < 65532
root = args.root.resolve()
root.mkdir(parents=True)
configs = []
for index, mode in enumerate(('early', 'delayed', 'delayed', 'early')):
    profile = root / f'{index + 1}-{mode}'
    data = profile / 'appdata' / 'PebbleNote'
    data.mkdir(parents=True)
    (profile / 'webview').mkdir()
    (profile / '.pebblenote-validation').write_bytes(b'PebbleNote native validation\n')
    for name in ('blobs', 'thumbs', 'previews', 'backups', 'logs'):
        (data / name).mkdir()
    database = data / 'pebblenote.db'
    connection = sqlite3.connect(database)
    for version, row in enumerate(migrations, 1):
        connection.executescript((snapshot / row['path']).read_text(encoding='utf-8'))
        connection.execute(f'PRAGMA user_version={version}')
    settings = {'autostart': False, 'max_items': 0, 'retention_days': 0, 'capture_images': True,
                'excluded_apps': [], 'language': 'en', 'theme': 'fluent', 'mode': 'light', 'font_size': 13}
    for key, value in settings.items():
        connection.execute('INSERT OR REPLACE INTO settings VALUES (?,?)', (key, json.dumps(value)))
    connection.commit()
    assert connection.execute('PRAGMA integrity_check').fetchone()[0] == 'ok'
    assert not connection.execute('PRAGMA foreign_key_check').fetchall()
    assert connection.execute('SELECT count(*) FROM notes').fetchone()[0] == 0
    assert connection.execute('SELECT count(*) FROM clips').fetchone()[0] == 0
    connection.close()
    fixture = {'synthetic': True, 'scenario': 'empty-cdp-diagnostic', 'databaseSchema': 9,
               'profileRoot': str(profile), 'dataDir': str(data), 'notes': 0, 'clips': 0,
               'databaseSha256': digest(database), 'settings': settings,
               'migrationSources': migrations, 'sourceManifestSha256': build['snapshotManifestSha256']}
    fixture_path = profile / 'cdp-memory-fixture.json'
    fixture_path.write_text(json.dumps(fixture, indent=2) + '\n', encoding='utf-8')
    run_id = root.name + f'-{index + 1}-{mode}'
    harness = ('cdp-memory.mjs', 'cdp-memory-summary.mjs', 'startup-memory.mjs', 'performance-memory.ps1', 'cdp-raw.mjs', 'host-context.mjs')
    config = {'runId': run_id, 'mode': mode, 'sequence': index + 1, 'exe': build['executable']['path'],
              'expectedExeSha256': build['executable']['sha256'], 'sourceManifest': str(manifest_path),
              'expectedSourceManifestSha256': build['snapshotManifestSha256'], 'expectedSchema': 9,
              'buildEvidence': str(args.build_evidence.resolve()), 'expectedBuildEvidenceSha256': digest(args.build_evidence),
              'profileRoot': str(profile), 'dataDir': str(data), 'python': args.python,
              'fixture': str(fixture_path), 'expectedFixtureSha256': digest(fixture_path),
              'cdpPort': args.first_port + index, 'startupMemory': {'samples': 60, 'intervalMs': 1000},
              'evidenceDir': str(ROOT / 'docs' / 'evidence' / run_id),
              'expectedHarnessSha256': {name: digest(HERE / name) for name in harness},
              'sourceBoundary': 'Pinned diagnostic schema9 snapshot only; no current product or production-release equivalence.'}
    config_path = profile / 'config.json'
    config_path.write_text(json.dumps(config, indent=2) + '\n', encoding='utf-8')
    configs.append(str(config_path))
(root / 'plan.json').write_text(json.dumps({'order': configs, 'modes': ['early', 'delayed', 'delayed', 'early'],
    'purpose': 'CDP attachment overhead diagnostic; no product acceptance claim', 'applicationStarted': False}, indent=2) + '\n', encoding='utf-8')
print(json.dumps({'configs': configs, 'schema': 9, 'applicationStarted': False}))
