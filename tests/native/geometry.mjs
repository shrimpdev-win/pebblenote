/** Native geometry/lifecycle checks on an explicitly handed-off synthetic raw-CDP instance.
 * Run: node tests/native/geometry.mjs --config CONFIG.json --pid OWNED_PID
 * This runner never launches an app, sends native input, or touches the clipboard.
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
import { LATEST_SCHEMA } from "./schema.mjs";

const exec = promisify(execFile);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const normalize = (value) => path.resolve(value.replace(/^\\\\\?\\/, "")).toLowerCase();
const same = (a, b) => normalize(a) === normalize(b);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const json = async (file) => JSON.parse((await fs.readFile(file, "utf8")).replace(/^\uFEFF/, ""));
async function until(work, description, timeout = 15000) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    try { last = await work(); if (last) return last; } catch (error) { last = error.message; }
    await sleep(100);
  }
  throw new Error(`${description} timed out (${JSON.stringify(last)})`);
}
async function sourceEvidence(value) {
  if (typeof value === "string") {
    assert.ok(path.isAbsolute(value), "sourceManifest file must be absolute");
    const bytes = await fs.readFile(value);
    const content = JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, ""));
    assert.ok(content && typeof content === "object" && !Array.isArray(content) && Object.keys(content).length, "Source manifest must contain metadata");
    return { path: value, sha256: sha256(bytes), content };
  }
  assert.ok(value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length, "Explicit sourceManifest object or absolute JSON file required");
  return structuredClone(value);
}

export async function runGeometry(config, expectedPid) {
  assert.equal(process.platform, "win32", "Native geometry requires Windows/WebView2");
  for (const key of ["exe", "profileRoot", "dataDir", "evidenceDir", "buildConfig"]) {
    assert.ok(typeof config[key] === "string" && path.isAbsolute(config[key]), `Explicit absolute config.${key} required`);
  }
  assert.ok(Number.isInteger(expectedPid) && expectedPid > 0, "Explicit owned PID required");
  assert.ok(Number.isInteger(config.cdpPort) && config.cdpPort > 1024 && config.cdpPort < 65536, "Explicit valid CDP port required");
  assert.equal(config.rawCdpOnly, true, "Only a raw-CDP profile is supported");
  assert.ok(same(config.dataDir, path.join(config.profileRoot, "appdata", "PebbleNote")), "Unexpected dataDir");
  for (const directory of [config.profileRoot, path.join(config.profileRoot, "appdata"), config.dataDir, path.join(config.profileRoot, "webview")]) {
    assert.ok((await fs.stat(directory)).isDirectory() && same(await fs.realpath(directory), directory), "Profile directories must not redirect through links/junctions");
  }
  assert.equal(await fs.readFile(path.join(config.profileRoot, ".pebblenote-validation"), "utf8"), "PebbleNote native validation\n");
  assert.match(config.expectedExeSha256 ?? "", /^[a-fA-F0-9]{64}$/, "Explicit expectedExeSha256 required");
  const binary = await fs.readFile(config.exe);
  assert.equal(sha256(binary), config.expectedExeSha256.toLowerCase(), "Pinned executable changed");
  assert.ok(binary.includes(Buffer.from("PEBBLENOTE_VALIDATION_ROOT")), "Validation bootstrap missing");
  const sourceManifest = await sourceEvidence(config.sourceManifest);
  const instance = await json(path.join(config.profileRoot, "instance.json"));
  assert.equal(instance.observer, "raw CDP from first connection; never Playwright/focus emulation");
  assert.equal(instance.pid, expectedPid);
  assert.equal(instance.cdpPort, config.cdpPort);
  assert.equal(instance.exeSha256, config.expectedExeSha256.toLowerCase());
  assert.ok(same(instance.exe, config.exe) && same(instance.profileRoot, config.profileRoot) && same(instance.dataDir, config.dataDir), "Owned raw instance/config mismatch");
  const fixture = await json(path.join(config.profileRoot, "accessibility-fixture.json"));
  assert.ok(fixture.synthetic === true && fixture.notes === 2 && fixture.databaseSchema === LATEST_SCHEMA, "Requires a two-note accessibility fixture at the current schema");
  assert.ok(same(fixture.profileRoot, config.profileRoot) && same(fixture.dataDir, config.dataDir), "Fixture profile mismatch");
  const notes = config.geometryNotes;
  assert.ok(Array.isArray(notes) && notes.length === 2, "geometryNotes must specify two fixture IDs and expected saved width/height");
  assert.deepEqual(notes.map((note) => note.id).sort((a, b) => a - b), [fixture.imeTitleNoteId, fixture.closePersistenceNoteId].sort((a, b) => a - b));
  for (const note of notes) assert.ok(Number.isSafeInteger(note.id) && note.id > 0 && Number.isInteger(note.width) && note.width >= 200 && Number.isInteger(note.height) && note.height >= 160, "Invalid geometry note specification");
  assert.ok(notes[0].width !== notes[1].width || notes[0].height !== notes[1].height, "Use two distinct saved fixture sizes");
  if (config.programmaticResize) {
    for (const key of ["note", "flyout"]) {
      const size = config.programmaticResize[key];
      assert.ok(Array.isArray(size) && size.length === 2 && size.every(Number.isInteger), `programmaticResize.${key} must be [width,height]`);
      assert.ok(size[0] >= (key === "flyout" ? 320 : 200) && size[1] >= (key === "flyout" ? 360 : 160), "Resize target is below the native minimum");
    }
  }
  const database = path.join(config.dataDir, "pebblenote.db");
  assert.ok(same(await fs.realpath(database), database), "DB must not redirect outside the fixture");
  const healthCode = "import json,sqlite3,sys; from pathlib import Path; c=sqlite3.connect(Path(sys.argv[1]).resolve(strict=True).as_uri()+'?mode=ro',uri=True); print(json.dumps({'schemaVersion':c.execute('PRAGMA user_version').fetchone()[0],'integrity':[r[0] for r in c.execute('PRAGMA integrity_check')],'foreignKeyViolations':c.execute('PRAGMA foreign_key_check').fetchall(),'noteIds':[r[0] for r in c.execute('SELECT id FROM notes ORDER BY id')],'clipCount':c.execute('SELECT count(*) FROM clips').fetchone()[0]}))";
  const { stdout } = await exec(config.python ?? "python", ["-c", healthCode, database], { windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
  const databaseHealth = JSON.parse(stdout);
  assert.equal(databaseHealth.schemaVersion, LATEST_SCHEMA);
  assert.deepEqual(databaseHealth.integrity, ["ok"]);
  assert.deepEqual(databaseHealth.foreignKeyViolations, []);
  assert.deepEqual(databaseHealth.noteIds, notes.map((note) => note.id).sort((a, b) => a - b));
  assert.equal(databaseHealth.clipCount, fixture.clips);

  await fs.mkdir(config.evidenceDir, { recursive: true });
  const output = path.join(config.evidenceDir, "native-geometry.json");
  const report = {
    suite: "BK-07 isolated native geometry", startedAt: new Date().toISOString(), passed: false,
    environment: { platform: process.platform, osRelease: os.release(), architecture: process.arch, node: process.version },
    sourceManifest, executable: { path: config.exe, sha256: sha256(binary), validationOnly: true },
    buildConfig: { path: config.buildConfig, sha256: sha256(await fs.readFile(config.buildConfig)) },
    runner: { path: "tests/native/geometry.mjs", sha256: sha256(await fs.readFile(fileURLToPath(import.meta.url))), cdpSha256: sha256(await fs.readFile(new URL("./cdp-raw.mjs", import.meta.url))) },
    databaseHealth, fixture, geometryNotes: notes, initialStatus: null,
    isolation: { pid: expectedPid, profileRoot: config.profileRoot, capturePaused: true, clipboardCalls: 0, nativeInputCalls: 0 },
    scope: "Synthetic profile; actual Tauri native inner/outer getters, saved logical dimensions and native lifecycle IPC. Not the production release artifact.",
    limitations: ["No physical mouse resizing, hit testing, compositor pixels, screenshot or native keyboard/menu gesture observation.", "Only the OS, scale factors and windows recorded here; no additional Windows/DPI/monitor coverage is implied.", "Raw CDP observes renderer rectangles; those rectangles do not prove native visible pixel boundaries.", "Source manifest is supplied by the build owner; the binary hash pin does not independently prove source provenance."],
    programmaticResizeRequested: config.programmaticResize ?? null, programmaticResizesCompleted: 0,
    scenarios: [], shutdown: null,
  };
  await fs.writeFile(output, JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
  let browser, flyout, owned = false;
  const invoke = async (command, args = {}, page = flyout) => {
    let timer;
    try {
      return await Promise.race([
        page.evaluate(({ command, args }) => window.__TAURI_INTERNALS__.invoke(command, args), { command, args }),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`IPC timeout: ${command}`)), 45000); }),
      ]);
    } finally { clearTimeout(timer); }
  };
  const status = async () => {
    const state = await invoke("validation_control", { action: "status" });
    assert.equal(state.pid, expectedPid);
    assert.ok(same(state.profileRoot, config.profileRoot) && same(state.dataDir, config.dataDir));
    assert.equal(state.capturePaused, true);
    return state;
  };
  async function pageFor(label) {
    await browser.refreshPages();
    for (const page of browser.contexts().flatMap((context) => context.pages())) {
      if (await page.evaluate(() => window.__TAURI_INTERNALS__?.metadata?.currentWindow?.label).catch(() => null) === label) return page;
    }
    return null;
  }
  async function geometry(name, label, expectedSize, visible = true) {
    const win = await until(async () => { const window = (await status()).windows.find((item) => item.label === label); return window?.visible === visible ? window : null; }, `${label} visibility ${visible}`);
    assert.ok(Number.isFinite(win.scaleFactor) && win.scaleFactor > 0, "Missing native DPI scale");
    const delta = { width: win.outerSize.width - win.innerSize.width, height: win.outerSize.height - win.innerSize.height };
    const logical = { width: win.innerSize.width / win.scaleFactor, height: win.innerSize.height / win.scaleFactor };
    const page = await until(() => pageFor(label), `${label} renderer`);
    const dom = await until(() => page.evaluate(() => {
      const root = document.getElementById("root")?.firstElementChild;
      const surface = document.querySelector("[data-note-surface]") ?? root?.querySelector("header")?.parentElement;
      if (!surface) return null;
      const rect = surface.getBoundingClientRect();
      return { viewport: { width: innerWidth, height: innerHeight }, devicePixelRatio, surface: { x: rect.x, y: rect.y, width: rect.width, height: rect.height }, rootPadding: root ? getComputedStyle(root).padding : null };
    }), `${label} surface`);
    const saved = label.startsWith("note-") ? await invoke("note_get", { id: Number(label.slice(5)) }) : null;
    const entry = { name, label, visible: win.visible, hwnd: win.hwnd, scaleFactor: win.scaleFactor, innerSize: win.innerSize, outerSize: win.outerSize, deltaPhysicalPixels: delta, logicalInner: logical, dom, savedNote: saved ? { width: saved.w, height: saved.h, opacity: saved.bgOpacity, transparent: saved.bgTransparent } : null };
    report.scenarios.push(entry);
    assert.deepEqual(delta, { width: 0, height: 0 }, `${name}: native outer/client gap`);
    for (const [actual, expected] of [[dom.surface.x, 0], [dom.surface.y, 0], [dom.surface.width, dom.viewport.width], [dom.surface.height, dom.viewport.height]]) assert.ok(Math.abs(actual - expected) <= 1, `${name}: surface/viewport mismatch`);
    if (expectedSize) {
      for (const [index, key] of ["width", "height"].entries()) {
        assert.ok(Math.abs(logical[key] - expectedSize[index]) <= 1 / win.scaleFactor + 0.001, `${name}: saved logical ${key} not restored within one physical pixel`);
        if (saved) assert.ok(Math.abs(saved[index === 0 ? "w" : "h"] - expectedSize[index]) <= 1 / win.scaleFactor + 0.001, `${name}: persisted ${key} changed`);
      }
    }
    return entry;
  }
  async function opacity(value, note) {
    await invoke("note_patch", { id: note.id, patch: { bgOpacity: value, bgTransparent: false } });
    const page = await until(() => pageFor(`note-${note.id}`), "note renderer");
    await until(() => page.evaluate((value) => {
      const surface = document.querySelector("[data-note-surface]");
      if (!surface) return false;
      const paper = document.querySelector('[class*="bgPaper"]');
      const background = getComputedStyle(surface).backgroundColor;
      return value === 50 ? !!paper && Number(getComputedStyle(paper).opacity) === 0.5
        : value === 0 ? !paper && background === "rgba(0, 0, 0, 0)" : !paper && background !== "rgba(0, 0, 0, 0)";
    }, value), `opacity ${value} renderer update`);
    await geometry(`note-opacity-${value}`, `note-${note.id}`, [note.width, note.height]);
  }
  async function resize(label, size) {
    const page = await until(() => pageFor(label), "resize renderer");
    await invoke("plugin:window|set_size", { label, value: { Logical: { width: size[0], height: size[1] } } }, page);
    await until(async () => {
      const win = (await status()).windows.find((window) => window.label === label);
      if (!win || ["width", "height"].some((key, index) => Math.abs(win.innerSize[key] / win.scaleFactor - size[index]) > 1 / win.scaleFactor + 0.001)) return false;
      if (!label.startsWith("note-")) return true;
      const note = await invoke("note_get", { id: Number(label.slice(5)) });
      return Math.abs(note.w - size[0]) <= 1 / win.scaleFactor + 0.001 && Math.abs(note.h - size[1]) <= 1 / win.scaleFactor + 0.001;
    }, `${label} native resize and persistence`);
    await geometry(`${label}-programmatic-resize-${size.join("x")}`, label, size);
    report.programmaticResizesCompleted++;
  }
  try {
    browser = await connectRaw(`http://127.0.0.1:${config.cdpPort}`);
    flyout = await until(() => pageFor("flyout"), "validation flyout");
    report.initialStatus = await status();
    owned = true;
    assert.deepEqual(report.initialStatus.windowLabels, ["flyout"], "Start before opening any other fixture windows");
    for (const specification of notes) {
      const note = await invoke("note_get", { id: specification.id });
      assert.equal(note.w, specification.width); assert.equal(note.h, specification.height);
      assert.ok(!note.bgHash && !note.bgChoices?.length && !note.bgTransparent && note.bgOpacity === 100 && !note.deletedAt && note.visible === false, "Geometry fixture requires hidden, opaque, image-free active notes");
    }
    const [firstNote, secondNote] = notes, label = `note-${firstNote.id}`, size = [firstNote.width, firstNote.height];
    await invoke("note_show", { id: firstNote.id });
    const first = await geometry("note-created-from-saved-size", label, size);
    for (const value of [100, 50, 0, 100]) await opacity(value, firstNote);
    assert.equal(await invoke("notes_toggle_all"), false);
    assert.equal((await geometry("note-hide-all", label, size, false)).hwnd, first.hwnd);
    assert.equal(await invoke("notes_toggle_all"), true);
    assert.equal((await geometry("note-show-all-existing-window", label, size)).hwnd, first.hwnd);
    await invoke("note_show", { id: firstNote.id });
    assert.equal((await geometry("note-explicit-show-existing-window", label, size)).hwnd, first.hwnd);
    if (config.programmaticResize) { await resize(label, config.programmaticResize.note); await resize(label, size); }
    await invoke("note_hide", { id: firstNote.id });
    await until(async () => !(await status()).windows.some((window) => window.label === label), "note closed after flush");
    await invoke("note_show", { id: firstNote.id });
    await geometry("note-recreated-after-close", label, size);
    await invoke("note_show", { id: secondNote.id });
    await geometry("second-note-created-from-saved-size", `note-${secondNote.id}`, [secondNote.width, secondNote.height]);
    await invoke("validation_control", { action: "show_flyout" });
    const initialFlyout = await geometry("flyout-shown", "flyout");
    const originalSize = [initialFlyout.logicalInner.width, initialFlyout.logicalInner.height];
    const reopenedSize = config.programmaticResize?.flyout ?? originalSize;
    if (config.programmaticResize) await resize("flyout", reopenedSize);
    await invoke("flyout_hide");
    const hidden = await geometry("flyout-hidden", "flyout", reopenedSize, false);
    await invoke("validation_control", { action: "show_flyout" });
    assert.equal((await geometry("flyout-reopened-existing-window", "flyout", reopenedSize)).hwnd, hidden.hwnd);
    if (config.programmaticResize) await resize("flyout", originalSize);
    const finalNote = await invoke("note_get", { id: firstNote.id });
    report.originalSavedNoteSizePreserved = finalNote.w === firstNote.width && finalNote.h === firstNote.height && finalNote.bgOpacity === 100;
    assert.equal(report.originalSavedNoteSizePreserved, true);
    report.passed = true;
  } catch (error) {
    report.failure = { message: error.message, stack: error.stack };
  } finally {
    if (owned) {
      let quitError = null, exited = false, cdpClosed = false;
      try {
        await status(); // Never send quit to a replacement or different profile.
        await invoke("validation_control", { action: "quit" });
      } catch (error) { quitError = error.message; }
      const deadline = Date.now() + 35000;
      while (Date.now() < deadline && (!exited || !cdpClosed)) {
        try { process.kill(expectedPid, 0); } catch (error) { if (error.code === "ESRCH") exited = true; else { quitError ??= error.message; break; } }
        try { await fetch(`http://127.0.0.1:${config.cdpPort}/json/version`, { signal: AbortSignal.timeout(500) }); } catch { cdpClosed = true; }
        if (!exited || !cdpClosed) await sleep(100);
      }
      report.shutdown = { requestedVia: "validation_control quit -> lifecycle::quit", exited, cdpClosed, quitError, forceTermination: false };
      report.passed &&= exited && cdpClosed;
    } else report.shutdown = { attempted: false, reason: "Native ownership was not verified; no quit or kill issued." };
    report.finishedAt = new Date().toISOString();
    await fs.writeFile(output, JSON.stringify(report, null, 2) + "\n");
    await browser?.disconnect();
  }
  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2), configIndex = args.indexOf("--config"), pidIndex = args.indexOf("--pid");
  assert.ok(configIndex >= 0 && args[configIndex + 1] && pidIndex >= 0 && args[pidIndex + 1], "Usage: geometry.mjs --config CONFIG.json --pid OWNED_PID");
  const report = await runGeometry(await json(args[configIndex + 1]), Number(args[pidIndex + 1]));
  console.log(JSON.stringify({ passed: report.passed, scenarios: report.scenarios.length, shutdown: report.shutdown, failure: report.failure?.message }));
  process.exit(report.passed ? 0 : 1);
}
