"""Copy the current tracked + untracked, non-ignored source into a new clean directory.

This is a working-tree snapshot, not a Git checkout or a remote CI run.
Dependencies, build output, local Cargo configuration and test profiles stay excluded.
"""
import argparse
import hashlib
import json
from pathlib import Path
import subprocess

parser = argparse.ArgumentParser()
parser.add_argument("source", type=Path)
parser.add_argument("destination", type=Path)
args = parser.parse_args()
source = args.source.resolve(strict=True)
destination = args.destination.resolve()
if destination.exists() or destination == source or source in destination.parents:
    raise SystemExit("destination must be a new directory outside the source tree")
files = subprocess.check_output(
    ["git", "ls-files", "--cached", "--others", "--exclude-standard", "-z"], cwd=source
).decode("utf-8").split("\0")
manifest = []
destination.mkdir(parents=True)
for relative in sorted(set(filter(None, files))):
    src = source / relative
    if not src.exists():
        continue  # Deleted working-tree entries are absent from this snapshot.
    if src.is_symlink() or source not in src.resolve().parents:
        raise SystemExit(f"refusing source link outside snapshot contract: {relative}")
    data = src.read_bytes()
    dst = destination / relative
    dst.parent.mkdir(parents=True, exist_ok=True)
    dst.write_bytes(data)
    manifest.append({"path": relative, "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()})
result = {
    "kind": "working-tree-source-snapshot", "source": str(source),
    "destination": str(destination),
    "head": subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=source, text=True).strip(),
    "files": manifest,
}
raw = json.dumps(result, ensure_ascii=False, indent=2).encode("utf-8")
(destination / "source-snapshot.json").write_bytes(raw)
print(json.dumps({"destination": str(destination), "files": len(manifest), "manifestSha256": hashlib.sha256(raw).hexdigest()}))
