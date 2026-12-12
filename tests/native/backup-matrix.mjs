/** BK-09 additional native DB backup matrix; only explicitly synthetic profiles.
 * Existing IPC only. Native file dialogs and restore-stage interruption are NOT bypassed.
 * Prepare: python tests/native/backup-matrix-fixture.py --profile-root ABS_NEW_PROFILE
 * Run: node tests/native/backup-matrix.mjs --config CONFIG.json [--attach-pid OWNED_PID]
 * Config has the same required exe/hash/source/profile/data/marker/port/evidence fields
 * as recovery.mjs. This runner self-launches unless an owned PID is explicitly attached.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { NativeApp } from "./recovery.mjs";
import { LATEST_SCHEMA } from "./schema.mjs";

const exec = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const same = (a, b) => path.resolve(a.replace(/^\\\\\?\\/, "")).toLowerCase() === path.resolve(b.replace(/^\\\\\?\\/, "")).toLowerCase();
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const hashFile = async (file) => sha256(await fs.readFile(file));
const readJson = async (file) => JSON.parse((await fs.readFile(file, "utf8")).replace(/^\uFEFF/, ""));
const noteKeys = ["id", "doc", "contentText", "title", "contentMd", "color", "images", "bgHash", "bgTint", "bgBlur", "bgPos", "bgChoices", "bgTransparent", "bgOpacity", "deletedAt"];
const settingKeys = ["language", "theme", "mode", "fontSize", "defaultNoteColor", "defaultNoteTransparent", "defaultNoteOpacity", "noteTitleAlwaysVisible", "defaultNoteBg", "defaultNoteBgChoices"];
const pick = (value, keys) => Object.fromEntries(keys.map((key) => [key, value[key]]));
const normalizeNote = (note) => ({ ...pick(note, noteKeys), images: [...note.images].sort() });
const normalizeSnapshot = (value) => ({ notes: value.notes.map(normalizeNote).sort((a, b) => a.id - b.id), settings: pick(value.settings, settingKeys) });
async function invoke(app, command, args = {}) {
  let timer;
  try {
    return await Promise.race([
      app.controlPage.evaluate(({ command, args }) => window.__TAURI_INTERNALS__.invoke(command, args), { command, args }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Native IPC timed out after 45 s: ${command}`)), 45_000); }),
    ]);
  } finally { clearTimeout(timer); }
}

async function assertIdentity(app) {
  const value = await app.control("status");
  assert.equal(value.pid, app.pid, "Live owned PID changed");
  assert.ok(same(value.profileRoot, app.root) && same(value.dataDir, app.data), "Native profile changed");
  assert.equal(value.capturePaused, true, "Capture must remain paused");
  return value;
}

async function checkedFile(parent, name) {
  assert.equal(path.basename(name), name, "Fixture/backup filename must not contain directories");
  assert.ok(name.endsWith(".db"));
  const file = path.join(parent, name);
  assert.ok((await fs.lstat(file)).isFile() && same(await fs.realpath(file), file), "Backup file must not redirect");
  return file;
}

async function snapshot(app, fixture) {
  await assertIdentity(app);
  const notes = [];
  for (const expected of fixture.initial.notes) notes.push(await app.note(expected.id));
  return normalizeSnapshot({ notes, settings: await invoke(app, "settings_get_all") });
}

async function databaseHealth(app, expectedClipCount = 0) {
  assert.ok(same(await fs.realpath(app.db), app.db), "Database must not redirect outside the profile");
  // NativeApp's recovery helper intentionally requires zero clips. This matrix alone
  // permits the final v9 fixture's three known synthetic clips after its restore.
  const source = "import json,sqlite3,sys; from pathlib import Path; c=sqlite3.connect(Path(sys.argv[1]).resolve(strict=True).as_uri()+'?mode=ro',uri=True); print(json.dumps({'schemaVersion':c.execute('PRAGMA user_version').fetchone()[0],'integrity':[r[0] for r in c.execute('PRAGMA integrity_check')],'foreignKeyViolations':c.execute('PRAGMA foreign_key_check').fetchall(),'clipCount':c.execute('SELECT count(*) FROM clips').fetchone()[0],'noteIds':[r[0] for r in c.execute('SELECT id FROM notes ORDER BY id')],'clipOrderIndex':[list(r) for r in c.execute(\"SELECT name,desc FROM pragma_index_xinfo('clips_recent') WHERE key=1 ORDER BY seqno\")]}))";
  const { stdout } = await exec(app.config.python ?? "python", ["-c", source, app.db], { windowsHide: true, maxBuffer: 1024 * 1024 });
  const health = JSON.parse(stdout);
  assert.equal(health.schemaVersion, LATEST_SCHEMA);
  assert.deepEqual(health.integrity, ["ok"]);
  assert.deepEqual(health.foreignKeyViolations, []);
  assert.equal(health.clipCount, expectedClipCount, "Only the expected synthetic fixture clips may exist");
  assert.deepEqual(health.noteIds, [1, 2], "Only the two synthetic fixture notes may exist");
  assert.deepEqual(health.clipOrderIndex, [["last_used_at", 1], ["id", 1]]);
  return { ...health, noteCount: health.noteIds.length };
}

async function imagesUnchanged(app, fixture) {
  const images = [];
  for (const image of fixture.images) {
    assert.match(image.hash, /^[a-f0-9]{64}$/);
    const file = path.join(app.data, "blobs", image.hash.slice(0, 2), `${image.hash}.png`);
    assert.ok(same(await fs.realpath(file), file) && (await fs.lstat(file)).isFile(), "Image path redirected or missing");
    assert.equal(await hashFile(file), image.fileSha256, "Referenced original image changed or disappeared");
    images.push({ hash: image.hash, sha256: image.fileSha256, bytes: (await fs.stat(file)).size });
  }
  return images;
}

async function absent(file) {
  try { await fs.access(file); return false; }
  catch (error) { if (error.code === "ENOENT") return true; throw error; }
}

async function rejectedCandidate(app, fixture, candidate) {
  await assertIdentity(app);
  const before = await snapshot(app, fixture), pid = app.pid;
  const source = await checkedFile(path.join(app.data, "backups"), candidate.name);
  assert.equal(await hashFile(source), candidate.sha256);
  let message = null;
  try { await invoke(app, "data_restore", { name: candidate.name }); }
  catch (error) { message = String(error); }
  assert.ok(message, "Invalid candidate must be rejected before restart");
  await assertIdentity(app);
  assert.equal(app.pid, pid);
  assert.deepEqual(await snapshot(app, fixture), before, "Rejected candidate changed note data or selected settings");
  assert.equal(await hashFile(source), candidate.sha256, "Rejected source file changed");
  assert.equal(await absent(path.join(app.data, "restore-pending.db")), true);
  assert.equal(await absent(path.join(app.data, "restore-journal.json")), true);
  return { name: candidate.name, error: message, unchangedSnapshot: before, sourceSha256: candidate.sha256,
    samePid: true, pendingAbsent: true, journalAbsent: true, images: await imagesUnchanged(app, fixture) };
}

export async function runBackupMatrix(config) {
  assert.ok(typeof config.evidenceDir === "string" && path.isAbsolute(config.evidenceDir));
  const report = { suite: "BK-09 additional native DB backup matrix", startedAt: new Date().toISOString(),
    status: "running", host: { platform: process.platform, osRelease: os.release(), architecture: process.arch, node: process.version },
    profileRoot: config.profileRoot, launches: [], processLog: [], results: [],
    scope: "Six actual DB backup/restore IPC scenarios on one dedicated synthetic profile; no OS clipboard or production profile.",
    noteComparisonFields: noteKeys, settingsComparisonFields: settingKeys,
    unexecuted: [
      { id: "missing-image-backup", status: "not_run", reason: "Outside this matrix; backup-missing-image.mjs verifies the owned native TaskDialog without bypassing confirmation." },
      { id: "restore-interruption-restart", status: "not_run", reason: "Outside this matrix; backup-interruption.mjs covers actual journal/database-replaced stage interruption with the opt-in validation hook." },
      { id: "cross-profile-zip-roundtrip", status: "not_run", reason: "data_export and data_import require native file dialogs and have no path argument/current validation hook. No new product API or confirmation bypass is added." },
      { id: "zip-target-settings-preservation", status: "not_run", reason: "Depends on cross-profile native ZIP roundtrip. DB settings restoration below does not establish ZIP target-setting preservation." },
    ],
    limitations: ["NativeApp uses Playwright CDP/focus emulation. These are persistence/IPC checks, not natural focus, native gestures, IME or foreground clipboard evidence.",
      "The legacy candidates are genuine schema-6 and schema-9 databases generated from their respective migration prefixes, not every historical backup version.",
      "Small synthetic PNG originals are shared by document/background references. No GIF, large archive or maximum image/document budget claim.",
      "Only the listed semantic note fields and selected global settings are compared; geometry/timestamps and validation-forced autostart/hotkeys are outside this contract.",
      "A normal data_restore restart and subsequent safety-backup restore are not forced interruption, crash or power-loss evidence.",
      "The measured binary/source manifest is pinned independently from this runner's source hash; this harness is not an ordinary installer or CI outcome."],
  };
  const app = new NativeApp(config, report);
  // No app start or mutation until both configuration and exact fixture inspection pass.
  await app.verifyConfiguration();
  const { stdout } = await exec(config.python ?? "python", [path.join(here, "backup-matrix-fixture.py"), "--inspect", app.root], { windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
  report.fixtureInspection = JSON.parse(stdout);
  const fixture = report.fixtureInspection.manifest;
  report.initialDatabaseHealth = await databaseHealth(app);
  report.nativeAppRunner = report.runner;
  report.runner = { path: "tests/native/backup-matrix.mjs", sha256: await hashFile(fileURLToPath(import.meta.url)), fixtureHelperSha256: await hashFile(path.join(here, "backup-matrix-fixture.py")) };
  await fs.mkdir(config.evidenceDir, { recursive: true });
  const output = path.join(config.evidenceDir, "native-backup-matrix.json");
  await fs.writeFile(output, JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
  const persist = () => fs.writeFile(output, JSON.stringify(report, null, 2) + "\n");
  let owned = false, expectedClipCount = 0;
  async function run(name, work) {
    const result = { name, status: "running", startedAt: new Date().toISOString() };
    report.results.push(result); await persist();
    const start = Date.now();
    try {
      result.evidence = await work();
      result.databaseHealth = await databaseHealth(app, expectedClipCount);
      result.status = "passed";
    }
    catch (error) { result.status = "failed"; result.error = { message: error.message, stack: error.stack }; throw error; }
    finally { result.durationMs = Date.now() - start; await persist(); console.log(`BK09_BACKUP_RESULT ${JSON.stringify({ name, status: result.status, durationMs: result.durationMs })}`); }
  }
  try {
    await app.start();
    await assertIdentity(app); owned = true;
    assert.deepEqual(await snapshot(app, fixture), normalizeSnapshot(fixture.initial), "Initial native note/settings state differs from synthetic fixture");
    await imagesUnchanged(app, fixture);
    await run("corrupt-backup-rejected-without-changing-live-data", () => rejectedCandidate(app, fixture, fixture.candidates.corrupt));
    await run("future-schema-backup-rejected-without-changing-live-data", () => rejectedCandidate(app, fixture, fixture.candidates.future));
    let beforeRestore, safetyName;
    await run("normal-backup-restores-notes-images-appearance-and-db-settings", async () => {
      const original = await snapshot(app, fixture);
      const created = await invoke(app, "data_backup");
      assert.ok(same(path.dirname(created), path.join(app.data, "backups")), "Backup returned outside owned profile");
      const source = await checkedFile(path.join(app.data, "backups"), path.basename(created));
      const sourceSha = await hashFile(source);
      const beforeNames = new Set((await invoke(app, "data_backups")).map((item) => item.name));
      for (const note of fixture.initial.notes) {
        const body = `Synthetic changed body before restore ${note.id}`;
        const src = `http://mmblob.localhost/orig/${note.images[0]}`;
        const doc = JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: body }] }, { type: "image", attrs: { src } }] });
        await invoke(app, "note_save", { id: note.id, title: `Synthetic changed title ${note.id}`, doc, contentText: body, contentMd: `${body}\n\n![](${src})`, blobHashes: note.images });
        await invoke(app, "note_patch", { id: note.id, patch: { color: "#224466", background: fixture.images[0].hash, backgroundChoices: fixture.images.map((image) => image.hash).reverse(), bgTint: 90, bgBlur: true, bgPos: 0, bgOpacity: 73, bgTransparent: false } });
      }
      await invoke(app, "settings_update", { patch: { theme: "neon", mode: "dark", fontSize: 20, defaultNoteColor: "#ABCDEF", defaultNoteOpacity: 79, defaultNoteTransparent: false, noteTitleAlwaysVisible: false } });
      beforeRestore = await snapshot(app, fixture);
      assert.notDeepEqual(beforeRestore, original, "Mutation must produce a different snapshot");
      await assertIdentity(app);
      await app.restore(path.basename(source));
      await assertIdentity(app);
      assert.deepEqual(await snapshot(app, fixture), original, "Normal backup did not restore semantic data/settings");
      assert.equal(await hashFile(source), sourceSha, "Selected source backup must remain immutable");
      const addedSafety = (await invoke(app, "data_backups")).filter((item) => item.name.endsWith("-before-restore.db") && !beforeNames.has(item.name));
      assert.equal(addedSafety.length, 1, "Expected one new pre-restore safety snapshot");
      safetyName = addedSafety[0].name;
      return { restored: original, snapshotBeforeRestore: beforeRestore, sourceBackup: path.basename(source), sourceSha256: sourceSha, safetyBackup: safetyName, images: await imagesUnchanged(app, fixture) };
    });
    await run("pre-restore-safety-backup-restores-the-immediately-previous-state", async () => {
      assert.ok(beforeRestore && safetyName);
      const file = await checkedFile(path.join(app.data, "backups"), safetyName);
      const sourceSha = await hashFile(file);
      await assertIdentity(app); await app.restore(safetyName); await assertIdentity(app);
      assert.deepEqual(await snapshot(app, fixture), beforeRestore, "Safety backup did not restore the immediately preceding note/settings state");
      assert.equal(await hashFile(file), sourceSha);
      return { sourceBackup: safetyName, sourceSha256: sourceSha, restored: beforeRestore, images: await imagesUnchanged(app, fixture) };
    });
    await run("schema-six-backup-migrates-to-current-with-defined-opacity-defaults", async () => {
      const candidate = fixture.candidates.legacy;
      const file = await checkedFile(path.join(app.data, "backups"), candidate.name);
      assert.equal(await hashFile(file), candidate.sha256);
      await assertIdentity(app); await app.restore(candidate.name); await assertIdentity(app);
      assert.deepEqual(await snapshot(app, fixture), normalizeSnapshot(fixture.legacyMigratedExpected));
      assert.equal(await hashFile(file), candidate.sha256, "Legacy selected source must not be migrated in place");
      const health = await databaseHealth(app);
      return { sourceSchema: 6, targetSchema: LATEST_SCHEMA, sourceSha256: candidate.sha256, sourceFileUnchanged: true,
        restored: await snapshot(app, fixture), databaseHealth: health, images: await imagesUnchanged(app, fixture) };
    });
    await run("schema-nine-backup-migrates-search-index-without-changing-selected-source", async () => {
      const candidate = fixture.candidates.previous;
      assert.equal(candidate.schemaVersion, 9);
      const file = await checkedFile(path.join(app.data, "backups"), candidate.name);
      assert.equal(await hashFile(file), candidate.sha256);
      await assertIdentity(app); await app.restore(candidate.name); await assertIdentity(app);
      expectedClipCount = 3;
      assert.deepEqual(await snapshot(app, fixture), normalizeSnapshot(fixture.previousMigratedExpected));
      assert.equal(await hashFile(file), candidate.sha256, "Schema-nine selected source must not be migrated in place");
      const clips = await invoke(app, "clips_list", { query: { query: "searchable", limit: 51 } });
      assert.deepEqual(clips, fixture.previousMigratedExpected.clips, "Restored v9 search must preserve full clip responses, pins, ties and OCR matches");
      return { sourceSchema: 9, targetSchema: LATEST_SCHEMA, sourceSha256: candidate.sha256, sourceFileUnchanged: true,
        restored: await snapshot(app, fixture), clips, databaseHealth: await databaseHealth(app, expectedClipCount), images: await imagesUnchanged(app, fixture) };
    });
    report.status = "passed_recorded_db_scope";
  } catch (error) {
    report.status = "failed"; report.error = { message: error.message, stack: error.stack };
  } finally {
    if (owned && app.pid) {
      try {
        await assertIdentity(app); await app.quit();
        report.shutdown = { normalQuit: true, forceTermination: false };
        report.finalDatabaseHealth = await databaseHealth(app, expectedClipCount);
      } catch (error) {
        report.cleanupError = String(error); report.status = "failed";
        report.shutdown = { normalQuit: false, forceTermination: false, ownerFollowupRequired: true };
      }
    } else report.shutdown = { attempted: false, ownerFollowupRequired: Boolean(app.pid), reason: "Native identity was not verified; no quit/kill issued." };
    // Do not use NativeApp.kill(): failed identity/restart cleanup belongs to the root owner.
    await app.browser?.close().catch(() => {});
    report.finishedAt = new Date().toISOString(); await persist();
  }
  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2), at = args.indexOf("--config"), attachAt = args.indexOf("--attach-pid");
  assert.ok(at >= 0 && args[at + 1], "Usage: backup-matrix.mjs --config CONFIG.json [--attach-pid OWNED_PID]");
  const config = await readJson(args[at + 1]);
  if (attachAt >= 0) {
    config.attachPid = Number(args[attachAt + 1]);
    assert.ok(Number.isSafeInteger(config.attachPid) && config.attachPid > 0);
  }
  const report = await runBackupMatrix(config);
  console.log(JSON.stringify({ status: report.status, passed: report.results.filter((result) => result.status === "passed").length,
    notRun: report.unexecuted.map((item) => item.id), cleanupError: report.cleanupError ?? null }));
  process.exit(report.status === "passed_recorded_db_scope" ? 0 : 1);
}
