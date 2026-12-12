/**
 * AR-01 native Tauri/WebView2 recovery checks. No mocked backend responses.
 * Requires the feature-gated validation build and its isolated profile marker.
 * Run: node tests/native/recovery.mjs --config <validation-config.json>
 * Configuration: { exe, expectedExeSha256, sourceManifest, profileRoot, dataDir,
 * cdpPort, markerFile, evidenceDir, python? }. Prepare a synthetic DB at the current schema first.
 * The root launcher owns compilation and marker creation. This runner never touches
 * the system clipboard: image paste events contain generated in-memory test files.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { LATEST_SCHEMA } from "./schema.mjs";
import { checkAbsentRestoreOverride } from "./restore-environment.mjs";

const exec = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../..");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const nonce = () => `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;

async function until(work, description, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    try {
      const value = await work();
      if (value) return value;
    } catch (error) { last = error; }
    await sleep(80);
  }
  throw new Error(`Timed out: ${description}${last ? `; ${last.message}` : ""}`);
}

function contained(root, candidate) {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative !== "" && !relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative);
}

async function exists(file) {
  try { await fs.access(file); return true; } catch { return false; }
}

const samePath = (a, b) => path.resolve(a.replace(/^\\\\\?\\/, "")).toLowerCase() === path.resolve(b.replace(/^\\\\\?\\/, "")).toLowerCase();

async function sourceEvidence(value) {
  if (typeof value === "string") {
    assert.ok(path.isAbsolute(value), "sourceManifest file must be absolute");
    const bytes = await fs.readFile(value);
    const content = JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, ""));
    assert.ok(content && typeof content === "object" && !Array.isArray(content) && Object.keys(content).length, "Source manifest must contain metadata");
    return { path: value, sha256: createHash("sha256").update(bytes).digest("hex"), content };
  }
  assert.ok(value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length, "Explicit sourceManifest object or absolute JSON file required");
  return structuredClone(value);
}

async function invoke(page, command, args = {}) {
  let timer;
  try {
    return await Promise.race([
      page.evaluate(({ command, args }) => window.__TAURI_INTERNALS__.invoke(command, args), { command, args }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Native IPC timed out after 45 s: ${command}`)), 45_000); }),
    ]);
  } finally { clearTimeout(timer); }
}

export async function installProbe(page, options = {}) {
  await page.evaluate((options) => {
    if (window.__ar01Probe) { Object.assign(window.__ar01Probe, options); return; }
    const original = window.fetch.bind(window);
    const probe = window.__ar01Probe = { events: [], holdSave: false, saveDelayMs: 0, uploadDelayMs: 0, releases: [], ...options };
    const wrapped = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input.url, location.href);
      const command = url.hostname === "ipc.localhost" ? decodeURIComponent(url.pathname.slice(1)) : "";
      const observed = ["note_save", "blob_put", "note_flush_ack", "note_hide", "note_delete", "note_draft_get", "note_draft_put", "app_info"].includes(command);
      const args = command && typeof init?.body === "string" ? JSON.parse(init.body) : {};
      const detail = command === "note_flush_ack" ? { request: args.request, success: args.success }
        : command === "note_save" ? { title: args.title, contentText: args.contentText }
        : command === "note_draft_put" ? { revision: args.revision, session: args.session, contentText: args.draft.text } : {};
      const entry = { command, at: Date.now(), phase: "requested", ...detail };
      if (observed) probe.events.push(entry);
      // Delays are explicit renderer-side scheduling faults. Every successful call
      // still executes the original native IPC, SQLite, and filesystem operation.
      if (command === "note_save" && probe.holdSave) await new Promise((release) => probe.releases.push(release));
      const delay = command === "note_save" ? probe.saveDelayMs : command === "blob_put" ? probe.uploadDelayMs : 0;
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      try {
        const result = await original(input, init);
        const failed = result.headers.get("Tauri-Response") === "error";
        if (observed) probe.events.push({ command, at: Date.now(), phase: failed ? "native-error" : "native-success", ...(failed ? { error: await result.clone().text() } : {}), ...detail });
        return result;
      } catch (error) {
        if (observed) probe.events.push({ command, at: Date.now(), phase: "native-error", error: String(error), ...detail });
        throw error;
      }
    };
    // Tauri's invoke/ipc properties are immutable. Observe its real custom-protocol
    // fetch transport instead; payloads, responses, callbacks and backend are unchanged.
    window.fetch = wrapped;
    if (window.fetch !== wrapped) throw new Error("Native fetch probe could not be installed");
  }, options);
  await invoke(page, "app_info");
  assert.ok((await events(page)).some((event) => event.command === "app_info" && event.phase === "native-success"), "Probe must observe actual native IPC before timing scenarios");
}

export async function releaseSaves(page) {
  await page.evaluate(() => {
    const probe = window.__ar01Probe;
    probe.holdSave = false;
    probe.saveDelayMs = 0;
    probe.releases.splice(0).forEach((release) => release());
  });
}

export async function events(page) { return page.evaluate(() => window.__ar01Probe?.events ?? []); }

export async function edit(page, title, body) {
  // Playwright drives the native WebView DOM. No React state or editor model is replaced.
  await page.locator('input[maxlength="100"]').fill(title);
  await page.locator(".tiptap").fill(body);
}

function imageHash(color, width = 12, height = 10) {
  const shape = Buffer.alloc(8);
  shape.writeUInt32LE(width, 0); shape.writeUInt32LE(height, 4);
  const pixels = Buffer.alloc(width * height * 4);
  for (let i = 0; i < pixels.length; i += 4) pixels.set([...color, 255], i);
  return createHash("sha256").update(shape).update(pixels).digest("hex");
}

async function pasteImages(page, images) {
  return page.locator(".tiptap").evaluate(async (element, images) => {
    const transfer = new DataTransfer();
    for (const item of images) {
      const canvas = document.createElement("canvas"); canvas.width = 12; canvas.height = 10;
      const context = canvas.getContext("2d");
      context.fillStyle = `rgb(${item.color.join(",")})`; context.fillRect(0, 0, 12, 10);
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
      transfer.items.add(new File([blob], item.name, { type: "image/png" }));
    }
    const started = Date.now();
    element.dispatchEvent(new ClipboardEvent("paste", { clipboardData: transfer, bubbles: true, cancelable: true }));
    return started;
  }, images);
}

function hashesInDocument(doc) {
  const found = [];
  const visit = (node) => {
    if (node.type === "image") found.push(node.attrs.src.split("/").at(-1));
    for (const child of node.content ?? []) visit(child);
  };
  visit(JSON.parse(doc));
  return found;
}

export class NativeApp {
  constructor(config, report) {
    this.config = config; this.report = report;
    this.root = path.resolve(config.profileRoot);
    this.data = path.join(this.root, "appdata", "PebbleNote");
    this.db = path.join(this.data, "pebblenote.db");
    this.endpoint = `http://127.0.0.1:${config.cdpPort}`;
    this.pid = null; this.browser = null; this.child = null;
  }

  async verifyConfiguration() {
    assert.equal(process.platform, "win32", "The native suite requires Windows/WebView2");
    for (const key of ["exe", "profileRoot", "dataDir", "markerFile", "evidenceDir"]) {
      assert.ok(typeof this.config[key] === "string" && path.isAbsolute(this.config[key]), `Explicit absolute config.${key} required`);
    }
    assert.ok(samePath(this.config.dataDir, this.data), "dataDir must match the exact validation profile layout");
    assert.ok(contained(os.tmpdir(), this.root) || contained(path.join(repo, "test-results"), this.root), "Profile must be a dedicated temporary validation directory");
    assert.ok(Number.isInteger(this.config.cdpPort) && this.config.cdpPort > 1024 && this.config.cdpPort < 65536);
    if (this.config.attachPid !== undefined) assert.ok(Number.isSafeInteger(this.config.attachPid) && this.config.attachPid > 0, "Invalid owned attachPid");
    assert.ok(path.isAbsolute(this.config.exe) && await exists(this.config.exe), "Validation binary missing");
    assert.ok(this.config.markerFile && contained(this.root, this.config.markerFile), "Explicit in-profile validation marker required");
    assert.equal(path.resolve(this.config.markerFile), path.join(this.root, ".pebblenote-validation"));
    assert.equal(await fs.readFile(this.config.markerFile, "utf8"), "PebbleNote native validation\n", "Root validation launcher must create the marker");
    for (const child of [this.root, path.join(this.root, "appdata"), path.join(this.root, "webview"), this.data]) {
      assert.ok((await fs.stat(child)).isDirectory());
      assert.ok(samePath(await fs.realpath(child), child), "Validation profile directories must not redirect through links/junctions");
    }
    this.report.sourceManifest = await sourceEvidence(this.config.sourceManifest);
    await this.verifyBinary();
    this.report.runner = { path: "tests/native/recovery.mjs", sha256: createHash("sha256").update(await fs.readFile(fileURLToPath(import.meta.url))).digest("hex") };
  }

  async verifyBinary() {
    assert.match(this.config.expectedExeSha256 ?? "", /^[a-fA-F0-9]{64}$/, "Explicit expectedExeSha256 required");
    const binary = await fs.readFile(this.config.exe);
    assert.ok(binary.includes(Buffer.from("PEBBLENOTE_VALIDATION_ROOT")), "Refusing a binary without the validation bootstrap");
    const sha256 = createHash("sha256").update(binary).digest("hex");
    assert.equal(sha256, this.config.expectedExeSha256.toLowerCase(), "Pinned validation executable changed");
    this.report.binary = { path: this.config.exe, sha256, bytes: binary.length };
  }

  async databaseHealth() {
    // The exact marked profile was checked first. Open read-only: a typo must not
    // create a new DB, and health inspection must not repair or migrate a fixture.
    assert.ok(samePath(await fs.realpath(this.db), this.db), "Database must not redirect outside the profile");
    const source = "import json,sqlite3,sys; from pathlib import Path; c=sqlite3.connect(Path(sys.argv[1]).resolve(strict=True).as_uri()+'?mode=ro',uri=True); print(json.dumps({'schemaVersion':c.execute('PRAGMA user_version').fetchone()[0],'integrity':[r[0] for r in c.execute('PRAGMA integrity_check')],'foreignKeyViolations':c.execute('PRAGMA foreign_key_check').fetchall(),'clipCount':c.execute('SELECT count(*) FROM clips').fetchone()[0]}))";
    const { stdout } = await exec(this.config.python ?? "python", ["-c", source, this.db], { windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
    const health = JSON.parse(stdout);
    assert.equal(health.schemaVersion, LATEST_SCHEMA, "Requires a synthetic fixture at the current schema");
    assert.deepEqual(health.integrity, ["ok"], "Fixture integrity_check failed");
    assert.deepEqual(health.foreignKeyViolations, [], "Fixture contains foreign-key violations");
    assert.equal(health.clipCount, 0, "Recovery fixture must contain no clipboard history");
    return health;
  }

  async start() {
    await this.verifyBinary();
    if (this.config.attachPid && !this.attachedInitially) {
      this.attachedInitially = true;
      await this.connect(this.config.attachPid);
      return this;
    }
    const env = {
      ...process.env,
      ...this.config.env,
      APPDATA: path.join(this.root, "appdata"),
      PEBBLENOTE_VALIDATION_ROOT: this.root,
      WEBVIEW2_USER_DATA_FOLDER: path.join(this.root, "webview"),
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-address=127.0.0.1 --remote-debugging-port=${this.config.cdpPort}`,
    };
    const environmentCheck = this.config.requireAbsentEnv
      ? checkAbsentRestoreOverride(env, this.config.requireAbsentEnv) : null;
    this.child = spawn(this.config.exe, [], { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    this.pid = this.child.pid;
    if (environmentCheck) (this.report.environmentChecks ??= []).push({ at: Date.now(), pid: this.pid, ...environmentCheck });
    this.child.on("error", (error) => { this.launchError = error; });
    const log = (kind) => (bytes) => this.report.processLog.push({ at: Date.now(), pid: this.child?.pid, kind, text: bytes.toString("utf8").slice(0, 20_000) });
    this.child.stdout.on("data", log("stdout")); this.child.stderr.on("data", log("stderr"));
    await this.connect(this.child.pid);
    return this;
  }

  async connect(expectedPid) {
    await this.verifyBinary();
    await until(async () => {
      if (this.launchError) throw this.launchError;
      const response = await fetch(`${this.endpoint}/json/version`, { signal: AbortSignal.timeout(1_000) });
      return response.ok;
    }, "isolated WebView2 CDP endpoint", 35_000);
    this.browser = await chromium.connectOverCDP(this.endpoint, { timeout: 15_000 });
    this.controlPage = await this.page("flyout");
    const status = await this.control("status");
    const info = await invoke(this.controlPage, "app_info");
    assert.ok(samePath(info.dataDir, this.data) && samePath(status.dataDir, this.data), "Native IPC must resolve only the disposable DB profile");
    assert.ok(samePath(status.profileRoot, this.root), "Native validation root does not match the owned profile");
    assert.equal(status.capturePaused, true, "Native validation capture must remain paused");
    assert.equal(info.capturePaused, true, "Clipboard capture must be paused before validation");
    assert.ok(Number.isInteger(status.pid) && status.pid > 0, "validation status must provide its PID");
    if (expectedPid !== undefined) assert.equal(status.pid, expectedPid, "Only the explicitly owned validation PID may be attached");
    this.pid = status.pid;
    this.report.launches.push({ at: Date.now(), pid: this.pid, status, appInfo: info });
    this.report.webviewVersion = await (await fetch(`${this.endpoint}/json/version`)).json();
    await invoke(this.controlPage, "settings_update", { patch: { language: "en" } });
  }

  async page(label) {
    return until(async () => {
      for (const context of this.browser.contexts()) {
        for (const page of context.pages()) {
          try {
            if (await page.evaluate(() => window.__TAURI_INTERNALS__?.metadata?.currentWindow?.label) === label) return page;
          } catch { /* A target may still be loading or closing. */ }
        }
      }
      return null;
    }, `native webview ${label}`);
  }

  async control(action, args = {}) { return invoke(this.controlPage, "validation_control", { action, ...args }); }

  async create() {
    const note = await invoke(this.controlPage, "note_create");
    const page = await this.page(`note-${note.id}`);
    await page.locator(".tiptap[contenteditable=true]").waitFor();
    await page.locator('input[maxlength="100"]:enabled').waitFor();
    await installProbe(page);
    return { id: note.id, page };
  }

  async show(id) {
    await invoke(this.controlPage, "note_show", { id });
    const page = await this.page(`note-${id}`);
    await page.locator(".tiptap[contenteditable=true]").waitFor();
    return page;
  }

  async note(id) { return invoke(this.controlPage, "note_get", { id }); }

  async dbAction(action, id) {
    const { stdout } = await exec(this.config.python ?? "python", [path.join(here, "recovery-db.py"), this.root, this.db, action, ...(id === undefined ? [] : [String(id)])], { windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
    return JSON.parse(stdout);
  }

  async quit() {
    const pid = this.pid;
    await this.control("quit").catch((error) => { if (!/closed|disconnect|destroyed/i.test(String(error))) throw error; });
    await until(() => !this.alive(pid), "normal process exit after native save ACK", 40_000);
    this.pid = null;
    await this.browser?.close().catch(() => {});
    this.browser = null;
  }

  alive(pid = this.pid) {
    try { process.kill(pid, 0); return true; }
    catch (error) { if (error.code === "ESRCH") return false; throw error; }
  }

  async kill() {
    if (!this.pid || !this.alive()) return;
    const pid = this.pid;
    // A cached PID may have been reused after an unexpected exit. Reconfirm the
    // live validation identity immediately before force termination. If the IPC
    // is unavailable, leave cleanup to the owner instead of guessing a process.
    const state = await this.control("status");
    assert.equal(state.pid, pid, "Refusing termination of a replacement PID");
    assert.ok(samePath(state.profileRoot, this.root) && samePath(state.dataDir, this.data), "Refusing termination outside the owned validation profile");
    assert.equal(state.capturePaused, true);
    await exec("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true });
    await until(() => !this.alive(pid), "forced isolated process-tree termination", 10_000);
    this.pid = null;
    await this.browser?.close().catch(() => {}); this.browser = null;
  }

  async restore(name) {
    const previousPid = this.pid;
    const previousEndpoint = (await (await fetch(`${this.endpoint}/json/version`)).json()).webSocketDebuggerUrl;
    await invoke(this.controlPage, "data_restore", { name }).catch((error) => {
      if (!/closed|disconnect|destroyed|disposed/i.test(String(error))) throw error;
    });
    await until(() => !this.alive(previousPid), "restore restart of old process", 40_000);
    await this.browser?.close().catch(() => {}); this.browser = null;
    // WebView2's old browser endpoint can outlive the Tauri process briefly.
    // Do not attach to that draining endpoint and confuse its disconnect with
    // a failed application restart.
    await until(async () => {
      const response = await fetch(`${this.endpoint}/json/version`, { signal: AbortSignal.timeout(1_000) });
      const version = await response.json();
      return version.webSocketDebuggerUrl && version.webSocketDebuggerUrl !== previousEndpoint;
    }, "new WebView2 endpoint after restore restart", 35_000);
    await this.connect();
    assert.notEqual(this.pid, previousPid, "restore must start a new process");
  }
}

const scenarios = [
  ["create-while-saving-native-ui", "AC-AR-01-2,AC-AR-01-3", async (app, evidence) => {
    let previous = await app.create();
    const expected = [];
    for (let index = 0; index < 8; index++) {
      await installProbe(previous.page, { holdSave: true });
      const body = `Create/save overlap ${index} ${nonce()}`, title = `Overlap ${index}`;
      await edit(previous.page, title, body);
      await until(async () => (await events(previous.page)).some((e) => e.command === "note_save" && e.phase === "requested"), "save ready during window creation");
      const creating = app.create();
      await releaseSaves(previous.page);
      const next = await creating;
      await until(async () => (await app.note(previous.id)).contentText === body, "save completes without blocking native WebView creation");
      expected.push({ id: previous.id, title, body }); previous = next;
    }
    evidence.overlapCount = expected.length; evidence.noteIds = expected.map((item) => item.id);
    for (const id of [...evidence.noteIds, previous.id]) await invoke(app.controlPage, "note_hide", { id });
  }],
  ["save-failure-retry", "AC-AR-01-1", async (app, evidence) => {
    const { id, page } = await app.create();
    const title = `native-failure-${nonce()}`, body = `Unsaved native body ${nonce()}`;
    await app.dbAction("fail-save", id);
    try {
      await edit(page, title, body);
      await until(async () => (await page.locator('[role="alert"]').allTextContents()).some((s) => s.includes("ar01_native_injected_write_failure")), "real SQLite failure is visible");
      await assert.rejects(() => invoke(app.controlPage, "note_hide", { id }));
      await assert.rejects(() => invoke(app.controlPage, "note_delete", { id }), (error) => !/not found|unknown|timed out/i.test(String(error)));
      assert.equal((await app.note(id)).deletedAt, null, "failed save must cancel moving the note to trash");
      await until(async () => await page.locator(".tiptap").getAttribute("contenteditable") === "true", "failed trash resumes editing before another close");
      await page.getByRole("button", { name: "Hide (you can reopen it from the library)", exact: true }).click();
      await until(async () => (await events(page)).some((e) => e.command === "note_hide" && e.phase === "native-error"), "native note close-button failure remains retryable");
      assert.equal(page.isClosed(), false);
      assert.equal(await page.locator(".tiptap").innerText(), body);
      await until(async () => await page.locator(".tiptap").getAttribute("contenteditable") === "true", "failed close resumes editing");
      assert.ok((await page.evaluate((id) => localStorage.getItem(`pn.note.draft.${id}`), id)).includes(body));
      assert.notEqual((await app.note(id)).contentText, body);
      evidence.failureTrace = await events(page);
      await page.screenshot({ path: path.join(app.config.evidenceDir, "ar01-native-save-failure.png") });
    } finally { await app.dbAction("allow-save"); }
    await page.getByRole("button", { name: "Retry saving", exact: true }).click();
    await until(async () => (await app.note(id)).contentText === body, "retry commits native SQLite body");
    await invoke(app.controlPage, "note_hide", { id });
    const reopened = await app.show(id);
    assert.equal(await reopened.locator(".tiptap").innerText(), body);
    assert.equal(await reopened.locator('input[maxlength="100"]').inputValue(), title);
    assert.equal(await reopened.evaluate((id) => localStorage.getItem(`pn.note.draft.${id}`), id), null);
    evidence.noteId = id;
  }],
  ["stale-save-keeps-newest-revision", "AC-AR-01-3", async (app, evidence) => {
    const { id, page } = await app.create();
    await installProbe(page, { holdSave: true });
    const oldBody = `Earlier delayed native revision ${nonce()}`;
    await edit(page, "Earlier delayed title", oldBody);
    // Drafts are snapshotted once the editor idles (PRD-0.2 B-09), not on every keystroke.
    let olderLocal = null;
    await until(async () => {
      olderLocal = await page.evaluate((id) => localStorage.getItem(`pn.note.draft.${id}`), id);
      return olderLocal !== null && JSON.parse(olderLocal).text === oldBody;
    }, "older local draft is written once the editor idles");
    await until(async () => (await events(page)).some((e) => e.command === "note_save" && e.contentText === oldBody), "old revision waits before native submission");
    const title = `Newest title ${nonce()}`, body = `Newest native revision ${nonce()}`;
    await edit(page, title, body);
    const close = invoke(app.controlPage, "note_hide", { id }).then(() => ({ success: true }), (error) => ({ success: false, error }));
    await until(async () => await page.locator(".tiptap").getAttribute("contenteditable") === "false", "close freezes newer revision while old save is pending");
    await releaseSaves(page);
    const closed = await close;
    if (!closed.success) throw closed.error;
    const saved = await app.note(id);
    assert.equal(saved.title, title); assert.equal(saved.contentText, body);
    const reopened = await app.show(id);
    assert.equal(await reopened.locator(".tiptap").innerText(), body);
    assert.equal(await reopened.locator('input[maxlength="100"]').inputValue(), title);
    // Simulate Chromium persisting an earlier setItem while losing the later
    // removeItem on process termination. The native commit watermark rejects it.
    assert.equal(JSON.parse(olderLocal).text, oldBody);
    await reopened.evaluate(({ id, raw }) => localStorage.setItem(`pn.note.draft.${id}`, raw), { id, raw: olderLocal });
    // Reload runs a fresh native get/recovery session without depending on the
    // window lifecycle used by the single-note close/show controls.
    await reopened.reload();
    await reopened.locator(".tiptap[contenteditable=true]").waitFor();
    assert.equal(await reopened.locator(".tiptap").innerText(), body);
    assert.equal((await app.note(id)).contentText, body);
    evidence.staleLocalStorageRejected = true;
    evidence.noteId = id; evidence.earlierBody = oldBody; evidence.newestBody = body;
    evidence.delayScope = "Earlier save held before real native submission; newer DOM revision added before release and close";
  }],
  ["partial-image-retry-order", "AC-AR-01-2", async (app, evidence) => {
    const { id, page } = await app.create();
    const colors = [[211, 21, 31], [23, 181, 47], [41, 61, 213]];
    let blocked;
    for (let n = 0; n < 200; n++) {
      colors[1] = [23, 181, n];
      const hashes = colors.map((color) => imageHash(color));
      const candidate = path.join(app.data, "blobs", hashes[1].slice(0, 2));
      if (hashes[0].slice(0, 2) !== hashes[1].slice(0, 2) && !await exists(candidate)) { blocked = candidate; break; }
    }
    assert.ok(blocked, "need an unused image shard for a reversible real IO failure");
    const hashes = colors.map((color) => imageHash(color));
    await fs.writeFile(blocked, "native validation blocks directory creation", { flag: "wx" });
    try {
      await pasteImages(page, colors.map((color, n) => ({ color, name: `native-order-${n}.png` })));
      await until(async () => (await page.locator('[role="alert"]').allTextContents()).some((s) => s.includes("native-order-0.png")), "partial native upload failure");
      assert.equal(await page.locator(".tiptap img").count(), 1);
      await assert.rejects(() => invoke(app.controlPage, "note_hide", { id }));
      assert.equal(page.isClosed(), false);
      evidence.failedTrace = await events(page);
    } finally { await fs.unlink(blocked); }
    await page.getByRole("button", { name: "Retry adding images", exact: true }).click();
    await until(async () => (await app.note(id)).images.length === 3, "retry stores all native images");
    const note = await app.note(id);
    assert.deepEqual(hashesInDocument(note.doc), hashes, "retry preserves input order without repeating the first image");
    for (const hash of hashes) assert.ok(await exists(path.join(app.data, "blobs", hash.slice(0, 2), `${hash}.png`)));
    await invoke(app.controlPage, "note_hide", { id });
    const reopened = await app.show(id);
    assert.equal(await reopened.locator(".tiptap img").count(), 3);
    evidence.noteId = id; evidence.imageHashes = hashes;
  }],
  ["pending-image-close-barrier", "AC-AR-01-2", async (app, evidence) => {
    const { id, page } = await app.create();
    await installProbe(page, { uploadDelayMs: 2_200 });
    const color = [91, 161, 23], hash = imageHash(color);
    const started = await pasteImages(page, [{ color, name: "native-slow-upload.png" }]);
    const close = invoke(app.controlPage, "note_hide", { id }).then(() => ({ success: true }), (error) => ({ success: false, error }));
    await sleep(1_650);
    assert.equal(page.isClosed(), false, "old 1.5-second deadline must not destroy an uploading editor");
    assert.equal(await page.locator(".tiptap").getAttribute("contenteditable"), "false");
    evidence.beforeCompletion = await events(page);
    assert.ok(!evidence.beforeCompletion.some((e) => e.command === "note_flush_ack"));
    const closed = await close;
    if (!closed.success) throw closed.error;
    evidence.closeAfterMs = Date.now() - started;
    assert.ok(evidence.closeAfterMs >= 2_100);
    const note = await app.note(id);
    assert.deepEqual(hashesInDocument(note.doc), [hash]);
    assert.ok(await exists(path.join(app.data, "blobs", hash.slice(0, 2), `${hash}.png`)));
    evidence.noteId = id; evidence.delayScope = "Renderer upload submission delayed 2,200 ms; original native blob_put executed afterward";
  }],
  ["native-timeout-and-late-save", "AC-AR-01-1,AC-AR-01-3", async (app, evidence) => {
    const { id, page } = await app.create();
    await installProbe(page, { holdSave: true });
    const body = `Timeout must preserve this revision ${nonce()}`;
    await edit(page, "Native timeout", body);
    const started = Date.now();
    await assert.rejects(() => invoke(app.controlPage, "note_hide", { id }));
    evidence.timeoutAfterMs = Date.now() - started;
    assert.ok(evidence.timeoutAfterMs >= 29_000 && evidence.timeoutAfterMs < 40_000);
    assert.equal(page.isClosed(), false);
    await until(async () => await page.locator(".tiptap").getAttribute("contenteditable") === "true", "native timeout resumes editor");
    await releaseSaves(page);
    await until(async () => (await app.note(id)).contentText === body, "late real save commits");
    await sleep(200);
    assert.equal(page.isClosed(), false, "late save must not revive a cancelled close");
    evidence.trace = await events(page);
    assert.ok(!evidence.trace.some((e) => e.command === "note_flush_ack" && e.success === true));
    await invoke(app.controlPage, "note_hide", { id });
    evidence.noteId = id;
  }],
  ["multiple-window-normal-quit", "AC-AR-01-2", async (app, evidence) => {
    const notes = [await app.create(), await app.create(), await app.create()];
    const expected = [];
    for (const { id, page } of notes) {
      await installProbe(page, { saveDelayMs: 2_100 });
      const title = `Quit-${id}-${nonce()}`, body = `Multiple native windows ${id} ${nonce()}`;
      await edit(page, title, body); expected.push({ id, title, body });
    }
    // The real hide-all command retains editors (individual close destroys them).
    // Its Low policy must allow unsaved hidden editors to ACK the global flush.
    assert.equal(await invoke(app.controlPage, "notes_toggle_all"), false, "Toggle result reports shown=false");
    const hidden = notes[0];
    const status = await app.control("status");
    evidence.hiddenEditorLabels = status.windows.filter((window) => window.label.startsWith("note-") && !window.visible).map((window) => window.label);
    assert.ok(evidence.hiddenEditorLabels.includes(`note-${hidden.id}`), "The global flush includes a live hidden editor");
    evidence.hiddenMemoryPolicy = (await app.control("trace")).filter((event) => event.event === "webview_memory_target"
      && event.details.label === `note-${hidden.id}` && event.details.level === "low").at(-1);
    assert.equal(evidence.hiddenMemoryPolicy?.details.succeeded, true, "Hidden WebView2 Low memory policy must still permit the global save ACK");
    const started = Date.now();
    await app.quit();
    evidence.quitAfterMs = Date.now() - started;
    const snapshot = await app.dbAction("snapshot");
    for (const item of expected) {
      const saved = snapshot.notes.find((n) => n.id === item.id);
      assert.equal(saved.title, item.title); assert.equal(saved.content_text, item.body); assert.equal(saved.visible, 1);
    }
    await app.start();
    for (const item of expected) {
      const page = await app.page(`note-${item.id}`);
      await until(async () => await page.locator(".tiptap").innerText() === item.body, "normal-quit contents reopen");
      assert.equal(await page.locator('input[maxlength="100"]').inputValue(), item.title);
    }
    evidence.noteIds = expected.map((n) => n.id);
    evidence.entryPoint = "feature-gated native control calls production lifecycle::quit; native tray menu gesture is a separate check";
  }],
  ["forced-process-tree-recovery", "AC-AR-01-3", async (app, evidence) => {
    const notes = [await app.create(), await app.create()];
    const expected = [];
    for (const { id, page } of notes) {
      await installProbe(page, { holdSave: true });
      const title = `Crash-${id}-${nonce()}`, body = `Latest unsaved native revision ${id} ${nonce()}`;
      await edit(page, title, body); expected.push({ id, title, body });
    }
    const imageNote = notes[1], color = [188, 71, 157], hash = imageHash(color);
    await pasteImages(imageNote.page, [{ color, name: "native-crash-draft.png" }]);
    await until(async () => await imageNote.page.locator(".tiptap img").count() === 1, "actual image inserted into unsaved draft");
    const imagePath = path.join(app.data, "blobs", hash.slice(0, 2), `${hash}.png`);
    const old = new Date(Date.now() - 3_600_000); await fs.utimes(imagePath, old, old);
    const before = await app.dbAction("snapshot");
    for (const item of expected) assert.notEqual(before.notes.find((n) => n.id === item.id).content_text, item.body, "DB must not already contain the unsaved revision");
    for (const item of notes) {
      const raw = await item.page.evaluate((id) => localStorage.getItem(`pn.note.draft.${id}`), item.id);
      assert.ok(raw); evidence[`draft-${item.id}`] = { bytes: Buffer.byteLength(raw), sha256: createHash("sha256").update(raw).digest("hex") };
    }
    // A localStorage setItem can still be in Chromium's volatile browser-process
    // cache. The native checkpoint ACK is the explicit durability boundary.
    for (const item of expected) {
      const journal = await until(async () => {
        const stored = JSON.parse(await fs.readFile(path.join(app.data, "drafts", `${item.id}.json`), "utf8"));
        return stored.draft.text === item.body && stored.draft.title === item.title
          && (item.id !== imageNote.id || hashesInDocument(stored.draft.doc).includes(hash)) ? stored : null;
      }, "latest native checkpoint is durably acknowledged before taskkill");
      const page = notes.find((note) => note.id === item.id).page;
      await until(async () => (await events(page)).some((event) => event.command === "note_draft_put"
        && event.phase === "native-success" && event.revision === journal.revision), "native checkpoint IPC ACK");
      evidence[`nativeCheckpoint-${item.id}`] = { revision: journal.revision, fingerprint: journal.fingerprint, at: journal.draft.at };
    }
    const lease = JSON.parse(await fs.readFile(path.join(app.data, "pending-uploads.json"), "utf8"));
    // Version 2 records each upload with its lease time (PRD-0.2 A-05).
    assert.equal(lease.version, 2);
    assert.ok(lease.leases.some((entry) => entry.hash === hash && Number.isFinite(entry.at)));
    evidence.preCrashDbHadNewestRevision = false;
    const started = Date.now(); await app.kill(); evidence.forceKillMs = Date.now() - started;
    await app.start();
    for (const item of expected) {
      const page = await app.page(`note-${item.id}`);
      await until(async () => (await app.note(item.id)).contentText === item.body, "crash draft is committed after restart");
      assert.equal(await page.locator('input[maxlength="100"]').inputValue(), item.title);
      assert.equal((await app.note(item.id)).title, item.title);
    }
    assert.ok(await exists(imagePath), "startup GC must preserve old-mtime image from the persistent draft lease");
    assert.deepEqual(hashesInDocument((await app.note(imageNote.id)).doc), [hash]);
    evidence.noteIds = expected.map((n) => n.id); evidence.imageHash = hash;
    evidence.scope = "Whole isolated app/WebView process tree killed after the latest native checkpoint ACK while main DB saves were held before submission; pre-checkpoint-ACK input and power-loss durability are not claimed";
  }],
  ["restore-flushes-all-windows", "AC-AR-01-2", async (app, evidence) => {
    const notes = [await app.create(), await app.create()];
    for (const { id, page } of notes) {
      await edit(page, `Before restore ${id}`, `Backup body ${id}`);
      await until(async () => (await app.note(id)).contentText === `Backup body ${id}`, "backup starting state committed");
    }
    const backup = await invoke(app.controlPage, "data_backup");
    const expected = [];
    for (const { id, page } of notes) {
      await installProbe(page, { saveDelayMs: 2_000 });
      const title = `Pre-restore latest ${id}`, body = `Must exist in safety backup ${id} ${nonce()}`;
      await edit(page, title, body);
      let raw = null;
      await until(async () => {
        raw = await page.evaluate((id) => localStorage.getItem(`pn.note.draft.${id}`), id);
        return raw !== null && JSON.parse(raw).text === body;
      }, "pre-restore local draft is written once the editor idles");
      expected.push({ id, title, body, raw });
    }
    await app.restore(path.basename(backup));
    for (const { id } of notes) assert.equal((await app.note(id)).contentText, `Backup body ${id}`);
    for (const item of expected) {
      const page = await app.page(`note-${item.id}`);
      assert.equal(JSON.parse(item.raw).text, item.body);
      await page.evaluate(({ id, raw }) => localStorage.setItem(`pn.note.draft.${id}`, raw), item);
      await page.reload();
      await page.locator(".tiptap[contenteditable=true]").waitFor();
      assert.equal(await page.locator(".tiptap").innerText(), `Backup body ${item.id}`);
    }
    evidence.preRestoreLocalStorageRejected = true;
    const files = (await fs.readdir(path.join(app.data, "backups"))).filter((n) => n.endsWith("-before-restore.db"));
    assert.ok(files.length > 0);
    const candidates = await Promise.all(files.map(async (name) => ({ name, modified: (await fs.stat(path.join(app.data, "backups", name))).mtimeMs })));
    candidates.sort((a, b) => b.modified - a.modified);
    const safety = path.join(app.data, "backups", candidates[0].name);
    const source = "import json,sqlite3,sys; c=sqlite3.connect('file:'+sys.argv[1]+'?mode=ro',uri=True); c.row_factory=sqlite3.Row; print(json.dumps([dict(r) for r in c.execute('SELECT id,title,content_text FROM notes')]))";
    assert.ok(contained(app.data, safety));
    const { stdout } = await exec(app.config.python ?? "python", ["-c", source, safety], { windowsHide: true });
    const safetyNotes = JSON.parse(stdout);
    for (const item of expected) {
      const saved = safetyNotes.find((n) => n.id === item.id);
      assert.equal(saved.title, item.title); assert.equal(saved.content_text, item.body);
    }
    evidence.restoredBackup = path.basename(backup); evidence.safetyBackup = path.basename(safety); evidence.noteIds = expected.map((n) => n.id);
  }],
];

export async function runRecovery(config, selected) {
  if (selected) {
    assert.ok(selected.length > 0, "Select at least one native scenario");
    for (const name of selected) assert.ok(scenarios.some(([known]) => known === name), `Unknown native scenario: ${name}`);
  }
  assert.ok(typeof config.evidenceDir === "string" && path.isAbsolute(config.evidenceDir), "Explicit absolute evidenceDir required");
  config = { ...config, evidenceDir: path.resolve(config.evidenceDir) };
  await fs.mkdir(config.evidenceDir, { recursive: true });
  const report = {
    suite: "AR-01 native recovery", startedAt: new Date().toISOString(),
    host: { platform: process.platform, osRelease: os.release(), architecture: process.arch, node: process.version },
    profileRoot: config.profileRoot,
    scope: "Real validation-feature Tauri/WebView2, real command/event IPC, real SQLite and image files; generated DOM input only; no system clipboard or user profile",
    limitations: ["Nine existing recovery scenarios; not a full corrupt/legacy/missing-image backup or cross-profile ZIP matrix.", "No physical power loss, pre-checkpoint-ACK loss guarantee, OS clipboard, IME, or native tray/keyboard gesture coverage.", "Source manifest is supplied by the build owner; the executable hash pin does not independently prove its source provenance."],
    launches: [], results: [], processLog: [],
  };
  const resultFile = path.join(config.evidenceDir, "ar01-native-results.json");
  await fs.writeFile(resultFile, JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
  const persist = () => fs.writeFile(resultFile, JSON.stringify(report, null, 2) + "\n");
  const app = new NativeApp(config, report);
  try {
    await app.verifyConfiguration();
    report.initialDatabaseHealth = await app.databaseHealth();
    await app.start();
    assert.equal((await app.dbAction("snapshot")).clipCount, 0, "Disposable fixture must not contain captured clipboard data");
    for (const [name, acceptanceCriteria, test] of scenarios) {
      if (selected && !selected.includes(name)) continue;
      const result = { name, acceptanceCriteria, startedAt: new Date().toISOString(), status: "running", evidence: {} };
      report.results.push(result); await persist();
      console.log(`AR01_NATIVE_START ${name}`);
      const started = Date.now();
      try {
        await test(app, result.evidence);
        assert.equal((await app.dbAction("snapshot")).clipCount, 0);
        result.status = "passed";
      } catch (error) {
        result.evidence.liveDiagnostics = await Promise.all(app.browser?.contexts().flatMap((context) => context.pages()).map(async (page) => ({
          url: page.url(), state: await page.evaluate(() => ({ label: window.__TAURI_INTERNALS__?.metadata?.currentWindow?.label,
            trace: window.__ar01Probe?.events ?? [], body: document.body.innerText })).catch(() => null),
        })) ?? []);
        result.status = "failed"; result.error = { message: error.message, stack: error.stack }; throw error;
      } finally {
        result.durationMs = Date.now() - started; await persist();
        console.log(`AR01_NATIVE_RESULT ${JSON.stringify({ name, status: result.status, durationMs: result.durationMs })}`);
      }
    }
    await app.quit();
    report.finalDatabaseHealth = await app.databaseHealth();
    report.status = "passed";
  } catch (error) {
    report.status = "failed"; report.error = { message: error.message, stack: error.stack };
    throw error;
  } finally {
    await app.kill().catch((error) => { report.cleanupError = String(error); });
    report.finishedAt = new Date().toISOString(); await persist();
  }
  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.includes("--list")) console.log(scenarios.map(([name, ac]) => `${name}: ${ac}`).join("\n"));
  else {
    const index = args.indexOf("--config");
    if (index < 0 || !args[index + 1]) throw new Error("Usage: node tests/native/recovery.mjs --config <isolated-config.json> [--only scenario,scenario]");
    const config = JSON.parse((await fs.readFile(args[index + 1], "utf8")).replace(/^\uFEFF/, ""));
    const attach = args.indexOf("--attach-pid");
    if (attach >= 0) {
      config.attachPid = Number(args[attach + 1]);
      assert.ok(Number.isInteger(config.attachPid) && config.attachPid > 0);
    }
    const only = args.indexOf("--only");
    await runRecovery(config, only >= 0 ? args[only + 1].split(",") : undefined);
  }
}
