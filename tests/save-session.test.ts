import { test } from "node:test";
import assert from "node:assert/strict";
import { SaveSession, readDraft, recoveryDraft } from "../src/note/save-session.ts";

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
};

test("repeated retry clicks share one image task without duplicate insertion", async () => {
  const gate = deferred();
  let attempts = 0, insertions = 0;
  const session = new SaveSession<string>(async () => {});
  const work = async () => {
    if (++attempts === 1) throw new Error("upload failed");
    await gate.promise;
    insertions++;
  };
  await assert.rejects(session.task("same-image", work));
  const first = session.retryTasks(), second = session.retryTasks();
  await new Promise((r) => setImmediate(r));
  assert.equal(attempts, 2);
  gate.resolve();
  await Promise.all([first, second, session.flush()]);
  assert.equal(insertions, 1);
});

test("failed writes retain the newest draft and block close until retry succeeds", async () => {
  let fail = true;
  const writes: string[] = [], acknowledgements: string[] = [];
  const session = new SaveSession<string>(async (s) => {
    if (fail) throw new Error("disk full");
    writes.push(s);
  }, (s) => acknowledgements.push(s));
  session.update("last edit");
  await assert.rejects(session.flush(), /disk full/);
  assert.equal(session.dirty, true);
  assert.deepEqual(acknowledgements, []);
  fail = false;
  await session.flush();
  assert.deepEqual(writes, ["last edit"]);
  assert.equal(session.dirty, false);
});

test("writes are serialized and old acknowledgement cannot clear a newer draft", async () => {
  const gate = deferred(), writes: string[] = [], acknowledgements: string[] = [];
  const session = new SaveSession<string>(async (s) => {
    writes.push(s);
    if (s === "old") await gate.promise;
  }, (s) => acknowledgements.push(s));
  session.update("old");
  const old = session.save();
  await new Promise((r) => setImmediate(r));
  session.update("new");
  const fresh = session.save();
  assert.deepEqual(writes, ["old"]);
  gate.resolve();
  await Promise.all([old, fresh]);
  assert.deepEqual(writes, ["old", "new"]);
  assert.deepEqual(acknowledgements, ["new"]);
});

test("close waits for image upload, insertion and final document write", async () => {
  const upload = deferred(), writes: string[] = [];
  const session = new SaveSession<string>(async (s) => { writes.push(s); });
  const task = session.task("image.png", async () => {
    await upload.promise;
    session.update("document with image");
  });
  let closed = false;
  const closing = session.flush().then(() => { closed = true; });
  await new Promise((r) => setImmediate(r));
  assert.equal(closed, false);
  upload.resolve();
  await Promise.all([task, closing]);
  assert.deepEqual(writes, ["document with image"]);
  assert.equal(closed, true);
});

test("failed images block flush and remain retryable without repeating successful work", async () => {
  let fail = true, attempts = 0;
  const session = new SaveSession<string>(async () => {});
  await assert.rejects(session.task("image.png", async () => { attempts++; if (fail) throw new Error("upload"); }));
  await assert.rejects(session.flush(), /image_upload_pending/);
  assert.deepEqual(session.failedTasks, ["image.png"]);
  fail = false;
  await session.retryTasks();
  await session.flush();
  assert.equal(attempts, 2);
  assert.deepEqual(session.failedTasks, []);
});

test("draft reader accepts a crash recovery snapshot and rejects malformed storage", () => {
  const draft = { version: 1, title: "title", doc: '{"type":"doc","content":[]}', text: "", markdown: "", blobs: [], at: 1 };
  assert.deepEqual(readDraft(JSON.stringify(draft)), draft);
  assert.equal(readDraft("{"), null);
  assert.equal(readDraft(JSON.stringify({ ...draft, blobs: ["../../file"] })), null);
});

test("native checkpoints start before save and coalesce pending edits to the latest revision", async () => {
  const first = deferred(), latest = deferred();
  const checkpoints: [string, number][] = [], writes: string[] = [];
  const session = new SaveSession<string>(async (value) => { writes.push(value); }, () => {}, async (value, revision) => {
    checkpoints.push([value, revision]);
    await (value === "first" ? first.promise : latest.promise);
  });
  session.update("first");
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(checkpoints, [["first", 1]]);
  for (let i = 2; i <= 100; i++) session.update(`revision ${i}`);
  const closing = session.flush();
  first.resolve();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(checkpoints, [["first", 1], ["revision 100", 100]]);
  assert.deepEqual(writes, []);
  latest.resolve();
  await closing;
  assert.deepEqual(writes, ["revision 100"]);
  assert.equal(session.dirty, false);
});

test("a failed native checkpoint still saves to the database, flagged so the older record is set aside", async () => {
  const writes: [string, boolean][] = [];
  const session = new SaveSession<string>(async (value, { checkpointFailed }) => { writes.push([value, checkpointFailed]); }, () => {}, async () => {
    throw new Error("journal_locked");
  });
  session.update("typed while the journal is locked");
  await session.flush();
  assert.deepEqual(writes, [["typed while the journal is locked", true]]);
  assert.equal(session.dirty, false);
});

test("when both the checkpoint and the flagged save fail, the draft stays dirty and retries", async () => {
  let fail = true;
  const writes: [string, boolean][] = [], checkpoints: string[] = [];
  const session = new SaveSession<string>(async (value, { checkpointFailed }) => {
    if (fail) throw new Error("disk_full");
    writes.push([value, checkpointFailed]);
  }, () => {}, async (value) => {
    checkpoints.push(value);
    if (fail) throw new Error("journal_disk_full");
  });
  session.update("recoverable input");
  await assert.rejects(session.flush(), /disk_full/);
  assert.equal(session.dirty, true);
  assert.deepEqual(writes, []);
  fail = false;
  await session.flush();
  assert.ok(checkpoints.length >= 2);
  assert.deepEqual(writes, [["recoverable input", false]]);
});

test("recovery chooses the newest local/native draft and prefers native on equal timestamps", () => {
  const native = { version: 1 as const, title: "native", doc: '{"type":"doc"}', text: "", markdown: "", blobs: [], at: 10 };
  assert.equal(recoveryDraft(null, native), native);
  assert.equal(recoveryDraft({ ...native, title: "older", at: 9 }, native), native);
  assert.equal(recoveryDraft({ ...native, title: "equal" }, native), native);
  const newer = { ...native, title: "newer local", at: 11 };
  assert.equal(recoveryDraft(newer, native), newer);
  assert.equal(recoveryDraft(newer, null, 11), null);
  assert.equal(recoveryDraft(newer, null, null), null);
  assert.equal(recoveryDraft(newer, native, null), native);
  assert.equal(recoveryDraft(newer, null, 10), newer);
});

test("when a newer edit arrives while a failing checkpoint is in flight, save writes the newest revision", async () => {
  const firstCheckpoint = deferred();
  const writes: [string, boolean][] = [];
  const session = new SaveSession<string>(
    async (value, { checkpointFailed }) => { writes.push([value, checkpointFailed]); },
    () => {},
    async (value) => {
      if (value === "v1") {
        await firstCheckpoint.promise;
      }
      throw new Error("journal_locked");
    },
  );
  session.update("v1");
  const saving = session.save();
  await new Promise((r) => setImmediate(r));
  session.update("v2");
  firstCheckpoint.resolve();
  await saving;
  assert.deepEqual(writes, [["v2", true]]);
  assert.equal(session.dirty, false);
});
