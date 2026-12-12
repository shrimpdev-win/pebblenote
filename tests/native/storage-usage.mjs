/** BK-04 real storage scan + synthetic note-save observation on an owned validation instance.
 * Root launches the raw-CDP instance. This runner never starts an app or touches clipboard.
 * Run: node tests/native/storage-usage.mjs --config CONFIG.json --pid OWNED_PID
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { connectRaw } from "./cdp-raw.mjs";

const exec = promisify(execFile);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const normalize = (value) => path.resolve(value.replace(/^\\\\\?\\/, "")).toLowerCase();
const same = (a, b) => normalize(a) === normalize(b);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const json = async (file) => JSON.parse((await fs.readFile(file, "utf8")).replace(/^\uFEFF/, ""));
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const contained = (parent, candidate) => {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate));
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};

async function sourceEvidence(value) {
  if (typeof value === "string") {
    assert.ok(path.isAbsolute(value), "sourceManifest must be an absolute JSON path");
    const bytes = await fs.readFile(value);
    const content = JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, ""));
    assert.ok(content && typeof content === "object" && !Array.isArray(content) && Object.keys(content).length, "Nonempty source manifest required");
    return { path: value, sha256: sha256(bytes), content };
  }
  assert.ok(value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length, "Actual sourceManifest object or absolute JSON path required");
  return structuredClone(value);
}

// These reads happen before the measured IPC interval. Only the explicitly marked
// synthetic profile is read; every fixture path is checked for redirects/reparse tags.
const fixtureCheck = String.raw`
import hashlib,json,sqlite3,sys
from pathlib import Path
root=Path(sys.argv[1]).resolve(strict=True)
data=root/'appdata'/'PebbleNote'
fixture=json.loads((root/'storage-fixture.json').read_text(encoding='utf-8'))
assert fixture['synthetic'] is True and fixture['databaseSchema']==len(list(Path(sys.argv[2]).glob('*.sql')))
assert Path(fixture['profileRoot']).resolve()==root and Path(fixture['dataDir']).resolve()==data
assert fixture['notes']==1 and fixture['clips']==0 and fixture['visibleNotes']==0
assert fixture['fixtureDirectory']=='usage-fixture' and fixture['fileCount']==20000 and fixture['bytesPerFile']==64
assert fixture['totalBytes']=='1280000' and fixture['fileNamePattern']=='item-{index:05d}.bin'
folder=data/'usage-fixture'
for item in [root,root/'appdata',data,root/'webview',folder,data/'pebblenote.db',root/'storage-fixture.json']:
    st=item.lstat()
    assert not item.is_symlink() and not (getattr(st,'st_file_attributes',0)&0x400)
    assert item.resolve(strict=True)==item
files=sorted(folder.iterdir())
assert len(files)==20000
total=0
for index,file in enumerate(files):
    st=file.lstat()
    assert file.name==f'item-{index:05d}.bin' and file.is_file() and not file.is_symlink()
    assert not (getattr(st,'st_file_attributes',0)&0x400) and file.resolve(strict=True)==file
    content=file.read_bytes()
    assert len(content)==64 and hashlib.sha256(content).hexdigest()==fixture['fileContentSha256']
    total+=len(content)
conn=sqlite3.connect((data/'pebblenote.db').as_uri()+'?mode=ro',uri=True)
health={'schemaVersion':conn.execute('PRAGMA user_version').fetchone()[0],'integrity':[r[0] for r in conn.execute('PRAGMA integrity_check')],'foreignKeyViolations':conn.execute('PRAGMA foreign_key_check').fetchall(),'noteIds':[r[0] for r in conn.execute('SELECT id FROM notes ORDER BY id')],'clipCount':conn.execute('SELECT count(*) FROM clips').fetchone()[0]}
assert health['schemaVersion']==fixture['databaseSchema'] and health['integrity']==['ok'] and health['foreignKeyViolations']==[]
assert health['noteIds']==[fixture['noteId']] and health['clipCount']==0
conn.close()
print(json.dumps({'fixture':fixture,'databaseHealth':health,'verifiedFiles':len(files),'verifiedBytes':str(total),'readOnly':True}))
`;

function verifyUsage(usage, config, fixture) {
  assert.ok(same(usage.root, config.dataDir), "Storage response root mismatch");
  const names = ["database", "originals", "thumbnails", "previews", "backups", "drafts", "logs", "other"];
  assert.ok(Array.isArray(usage.categories));
  assert.deepEqual(usage.categories.map((part) => part.category).sort(), [...names].sort());
  const decimal = (value) => { assert.match(value, /^(0|[1-9][0-9]*)$/); return BigInt(value); };
  const integer = (value) => { assert.ok(Number.isSafeInteger(value) && value >= 0); return value; };
  let bytes = 0n, files = 0, failed = 0, skipped = 0;
  for (const part of usage.categories) {
    bytes += decimal(part.bytes); files += integer(part.files);
    failed += integer(part.failed); skipped += integer(part.skipped);
    assert.equal(part.complete, true, `Incomplete category: ${part.category}`);
  }
  assert.equal(decimal(usage.totalBytes), bytes, "Total bytes must equal the exact BigInt category sum");
  assert.equal(integer(usage.fileCount), files);
  assert.equal(integer(usage.failed), failed); assert.equal(integer(usage.skipped), skipped);
  assert.equal(usage.complete, true); assert.equal(usage.limitReached, false);
  assert.equal(failed, 0); assert.equal(skipped, 0); assert.equal(usage.excludedWebViewData, true);
  assert.ok(Number.isSafeInteger(usage.measuredAtMs) && usage.measuredAtMs > 0);
  integer(usage.durationMs);
  const other = usage.categories.find((part) => part.category === "other");
  assert.ok(other.files >= fixture.fileCount, "Synthetic other files must be included");
  assert.ok(decimal(other.bytes) >= BigInt(fixture.totalBytes), "Synthetic other bytes must be included");
  return { categoriesSumVerified: true, complete: true, limitReached: false,
    fixtureCategory: "other", fixtureFiles: fixture.fileCount, fixtureBytes: fixture.totalBytes,
    otherAdditionalFiles: other.files - fixture.fileCount,
    otherAdditionalBytes: (BigInt(other.bytes) - BigInt(fixture.totalBytes)).toString(),
    extraFilesExplanation: "Native runtime metadata (for example profile.lock) may also belong to other. Live DB/WAL/log bytes are not an atomic snapshot." };
}

export async function runStorageUsage(config, expectedPid) {
  assert.equal(process.platform, "win32", "Requires native Windows/WebView2");
  for (const key of ["exe", "profileRoot", "dataDir", "evidenceDir", "buildConfig"]) {
    assert.ok(typeof config[key] === "string" && path.isAbsolute(config[key]), `Explicit absolute ${key} required`);
  }
  assert.ok(contained(path.join(repo, "test-results"), config.profileRoot) || contained(os.tmpdir(), config.profileRoot), "Only explicit test-results/temp synthetic profiles are supported");
  assert.ok(Number.isSafeInteger(expectedPid) && expectedPid > 0, "Explicit owned PID required");
  assert.ok(Number.isInteger(config.cdpPort) && config.cdpPort > 1024 && config.cdpPort < 65536);
  assert.equal(config.rawCdpOnly, true);
  assert.ok(same(config.dataDir, path.join(config.profileRoot, "appdata", "PebbleNote")));
  for (const directory of [config.profileRoot, path.join(config.profileRoot, "appdata"), config.dataDir, path.join(config.profileRoot, "webview")]) {
    assert.ok((await fs.stat(directory)).isDirectory() && same(await fs.realpath(directory), directory), "Profile redirects are not allowed");
  }
  assert.equal(await fs.readFile(path.join(config.profileRoot, ".pebblenote-validation"), "utf8"), "PebbleNote native validation\n");
  assert.match(config.expectedExeSha256 ?? "", /^[a-fA-F0-9]{64}$/, "Pinned executable hash required");
  const binary = await fs.readFile(config.exe);
  assert.equal(sha256(binary), config.expectedExeSha256.toLowerCase(), "Pinned executable changed");
  assert.ok(binary.includes(Buffer.from("PEBBLENOTE_VALIDATION_ROOT")), "Validation bootstrap missing");
  const sourceManifest = await sourceEvidence(config.sourceManifest);
  const instance = await json(path.join(config.profileRoot, "instance.json"));
  assert.equal(instance.observer, "raw CDP from first connection; never Playwright/focus emulation");
  assert.equal(instance.pid, expectedPid); assert.equal(instance.cdpPort, config.cdpPort);
  assert.equal(instance.exeSha256, config.expectedExeSha256.toLowerCase());
  assert.ok(same(instance.exe, config.exe) && same(instance.profileRoot, config.profileRoot) && same(instance.dataDir, config.dataDir));
  const migrations = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src-tauri/src/db/migrations");
  const { stdout } = await exec(config.python ?? "python", ["-c", fixtureCheck, config.profileRoot, migrations], { windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
  const preflight = JSON.parse(stdout);
  await fs.mkdir(config.evidenceDir, { recursive: true });
  const output = path.join(config.evidenceDir, "native-storage-usage.json");
  const report = { suite: "BK-04 native storage usage and synthetic saves", startedAt: new Date().toISOString(), passed: false,
    environment: { platform: process.platform, release: os.release(), architecture: process.arch, node: process.version },
    executable: { path: config.exe, sha256: sha256(binary), validationOnly: true }, sourceManifest,
    buildConfig: { path: config.buildConfig, sha256: sha256(await fs.readFile(config.buildConfig)) },
    runner: { path: "tests/native/storage-usage.mjs", sha256: sha256(await fs.readFile(fileURLToPath(import.meta.url))), cdpSha256: sha256(await fs.readFile(new URL("./cdp-raw.mjs", import.meta.url))) },
    preflight, isolation: { pid: expectedPid, profileRoot: config.profileRoot, capturePaused: true, clipboardCalls: 0, nativeInputCalls: 0 },
    initialStatus: null, observation: null, usageAssertions: null, shutdown: null,
    limitations: ["Only the explicitly synthetic note is changed; ten direct note_save round trips are followed by note_get verification.",
      "A successful note_save response is the native editor snapshot operation, not a draft checkpoint/flush ACK or crash/power-loss guarantee.",
      "Renderer monotonic timestamps bound IPC in-flight intervals. Completion before the scan response is not proof of simultaneous execution within the Rust filesystem loop.",
      "If the scan completes before a save response, overlap is unobserved; this is recorded without inventing a latency threshold or lock-contention conclusion.",
      "The storage result is a live traversal, not an atomic snapshot. Runtime DB/WAL/log files may change during scanning.",
      "Read-only fixture content/hash preflight warms file and metadata caches. This is not a cold-cache scan benchmark.",
      "Clipboard capture stays paused. Actual clipboard ingestion/throughput, foreground UI responsiveness, physical input and full-disk performance are not measured.",
      "Binary hash pins identity; source provenance still depends on the build owner's actual manifest."],
  };
  await fs.writeFile(output, JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
  let browser, flyout, owned = false;
  const invoke = (command, args = {}) => flyout.evaluate(({ command, args }) => window.__TAURI_INTERNALS__.invoke(command, args), { command, args });
  const status = async () => {
    const value = await invoke("validation_control", { action: "status" });
    assert.equal(value.pid, expectedPid);
    assert.ok(same(value.profileRoot, config.profileRoot) && same(value.dataDir, config.dataDir));
    assert.equal(value.capturePaused, true);
    return value;
  };
  try {
    browser = await connectRaw(`http://127.0.0.1:${config.cdpPort}`);
    for (const page of browser.contexts().flatMap((context) => context.pages())) {
      if (await page.evaluate(() => window.__TAURI_INTERNALS__?.metadata?.currentWindow?.label).catch(() => null) === "flyout") { flyout = page; break; }
    }
    assert.ok(flyout, "No native flyout target");
    report.initialStatus = await status();
    owned = true;
    assert.deepEqual(report.initialStatus.windowLabels, ["flyout"], "Use a fresh fixture before opening other windows");
    const fixture = preflight.fixture;
    const initial = await invoke("note_get", { id: fixture.noteId });
    assert.equal(initial.id, fixture.noteId); assert.equal(initial.title, fixture.noteTitle);
    assert.equal(initial.contentText, fixture.noteBody); assert.equal(initial.doc, fixture.noteDoc);
    assert.equal(initial.visible, false); assert.ok(!initial.deletedAt);
    report.observation = await flyout.evaluate(async ({ id }) => {
      const invoke = (command, args = {}) => window.__TAURI_INTERNALS__.invoke(command, args);
      const begin = performance.now();
      const elapsed = () => performance.now() - begin;
      const observation = { clock: "renderer performance.now milliseconds from common begin", timeOriginEpochMs: performance.timeOrigin,
        beginMonotonicMs: begin, scan: { requestedMs: elapsed(), completedMs: null, result: null, error: null }, saves: [] };
      // Submit the real native scan first, then ten sequential real DB snapshots.
      // Both promises progress without artificial scan delays or backend stubs.
      const scan = invoke("data_storage_usage").then((result) => {
        observation.scan.completedMs = elapsed(); observation.scan.result = result;
      }, (error) => { observation.scan.completedMs = elapsed(); observation.scan.error = String(error); });
      for (let index = 1; index <= 10; index++) {
        const body = `Synthetic BK-04 scan/save iteration ${index}. No user data.`;
        const title = `Synthetic storage save ${index}`;
        const doc = JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: body }] }] });
        const sample = { index, requestedMs: elapsed(), saveCompletedMs: null, getCompletedMs: null, matches: false, error: null };
        observation.saves.push(sample);
        try {
          await invoke("note_save", { id, title, doc, contentText: body, contentMd: body, blobHashes: [] });
          sample.saveCompletedMs = elapsed();
          const note = await invoke("note_get", { id });
          sample.getCompletedMs = elapsed();
          sample.matches = note.id === id && note.title === title && note.doc === doc && note.contentText === body && note.contentMd === body;
          sample.savedTitle = note.title;
        } catch (error) { sample.error = String(error); break; }
      }
      await scan;
      return observation;
    }, { id: fixture.noteId });
    const { scan, saves } = report.observation;
    assert.equal(scan.error, null, `Native scan failed: ${scan.error}`);
    report.usageAssertions = verifyUsage(scan.result, config, fixture);
    assert.equal(saves.length, 10);
    for (const sample of saves) { assert.equal(sample.error, null); assert.equal(sample.matches, true, `Save/readback mismatch ${sample.index}`); }
    report.observation.saveLatencyMs = saves.map((sample) => sample.saveCompletedMs - sample.requestedMs);
    report.observation.saveAndGetLatencyMs = saves.map((sample) => sample.getCompletedMs - sample.requestedMs);
    report.observation.savesCompletedWhileScanIpcPending = saves.filter((sample) => sample.saveCompletedMs < scan.completedMs).length;
    report.observation.readbacksCompletedWhileScanIpcPending = saves.filter((sample) => sample.getCompletedMs < scan.completedMs).length;
    report.observation.overlapOutcome = report.observation.savesCompletedWhileScanIpcPending > 0 ? "save_completed_while_scan_ipc_pending" : "overlap_not_observed";
    report.observation.nativeWorkerOverlapProven = false;
    report.finalStatus = await status();
    report.passed = true;
  } catch (error) {
    report.failure = { message: error.message, stack: error.stack };
  } finally {
    if (owned) {
      let quitError = null, exited = false, cdpClosed = false, requested = false;
      try { await status(); requested = true; await invoke("validation_control", { action: "quit" }); }
      catch (error) { quitError = error.message; }
      if (requested) {
        const deadline = Date.now() + 35000;
        while (Date.now() < deadline && (!exited || !cdpClosed)) {
          try { process.kill(expectedPid, 0); } catch (error) { if (error.code === "ESRCH") exited = true; else { quitError ??= error.message; break; } }
          try { await fetch(`http://127.0.0.1:${config.cdpPort}/json/version`, { signal: AbortSignal.timeout(500) }); } catch { cdpClosed = true; }
          if (!exited || !cdpClosed) await sleep(100);
        }
      }
      report.shutdown = { requestedVia: requested ? "validation_control quit -> lifecycle::quit" : null, exited, cdpClosed, quitError, forceTermination: false };
      report.passed &&= requested && exited && cdpClosed;
    } else report.shutdown = { attempted: false, reason: "Ownership not verified; no quit/kill issued." };
    report.finishedAt = new Date().toISOString();
    await fs.writeFile(output, JSON.stringify(report, null, 2) + "\n");
    await browser?.disconnect();
  }
  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2), configAt = args.indexOf("--config"), pidAt = args.indexOf("--pid");
  assert.ok(configAt >= 0 && args[configAt + 1] && pidAt >= 0 && args[pidAt + 1], "Usage: storage-usage.mjs --config CONFIG.json --pid OWNED_PID");
  const result = await runStorageUsage(await json(args[configAt + 1]), Number(args[pidAt + 1]));
  console.log(JSON.stringify({ passed: result.passed, saves: result.observation?.saves.length ?? 0,
    overlapOutcome: result.observation?.overlapOutcome ?? null, shutdown: result.shutdown, failure: result.failure?.message }));
  process.exit(result.passed ? 0 : 1);
}
