/** Serializes writes and keeps the newest unsaved revision after a failure. */
export interface WriteOptions {
  /** The recovery checkpoint for this revision failed; the backend must set the older one aside. */
  checkpointFailed: boolean;
}

export class SaveSession<T> {
  private write: (value: T, options: WriteOptions) => Promise<void>;
  private onSaved: (value: T) => void;
  private checkpointWrite?: (value: T, revision: number) => Promise<void>;
  private checkpointRevision = 0;
  private checkpointRun: Promise<void> | null = null;
  private revision = 0;
  private savedRevision = 0;
  private snapshot: T | undefined;
  private tail: Promise<void> = Promise.resolve();
  private tasks = new Set<Promise<void>>();
  private tasksByKey = new Map<string, Promise<void>>();
  private taskFailures = new Map<string, () => Promise<void>>();

  constructor(write: (value: T, options: WriteOptions) => Promise<void>, onSaved: (value: T) => void = () => {}, checkpoint?: (value: T, revision: number) => Promise<void>) {
    this.write = write;
    this.onSaved = onSaved;
    this.checkpointWrite = checkpoint;
  }

  update(value: T) {
    this.snapshot = value;
    this.revision++;
    // Recovery persistence must not wait for the editor's normal save debounce.
    // A single in-flight checkpoint coalesces subsequent input to the newest value.
    void this.checkpoint().catch(() => {});
  }

  get dirty() { return this.revision !== this.savedRevision; }
  get failedTasks() { return [...this.taskFailures.keys()]; }

  private async checkpoint(): Promise<void> {
    if (!this.checkpointWrite) return;
    while (this.checkpointRevision < this.revision && this.snapshot !== undefined) {
      if (!this.checkpointRun) {
        const value = this.snapshot, revision = this.revision;
        const run = Promise.resolve().then(() => this.checkpointWrite!(value, revision)).then(() => {
          this.checkpointRevision = revision;
        });
        this.checkpointRun = run;
        const settled = () => { if (this.checkpointRun === run) this.checkpointRun = null; };
        void run.then(settled, settled);
      }
      await this.checkpointRun;
    }
  }

  save(): Promise<void> {
    const run = this.tail.catch(() => {}).then(async () => {
      if (!this.dirty || this.snapshot === undefined) return;
      let revision: number, value: T;
      let checkpointFailed = false;
      do {
        revision = this.revision;
        value = this.snapshot;
        try {
          await this.checkpoint();
        } catch {
          // A recovery journal that cannot be written must not also block the authoritative
          // save. Refresh to the newest snapshot so an edit typed while the failing checkpoint
          // was in flight is not overwritten by an older revision.
          revision = this.revision;
          value = this.snapshot!;
          checkpointFailed = this.checkpointRevision < revision;
          break;
        }
        // Input received while a checkpoint was pending must itself be ACKed
        // before its snapshot can be written to the authoritative database.
      } while (revision !== this.revision);
      await this.write(value, { checkpointFailed });
      this.savedRevision = revision;
      // A newer draft must never be removed by an older write's acknowledgement.
      if (revision === this.revision) this.onSaved(value);
    });
    this.tail = run;
    return run;
  }

  /** Call synchronously when accepting work, before any file read/upload awaits. */
  task(key: string, work: () => Promise<void>): Promise<void> {
    const active = this.tasksByKey.get(key);
    if (active) return active;
    const pending = Promise.resolve().then(work).then(() => {
      this.taskFailures.delete(key);
    }, (error) => {
      this.taskFailures.set(key, work);
      throw error;
    });
    this.tasks.add(pending);
    this.tasksByKey.set(key, pending);
    // Attach both handlers so bookkeeping never creates an unhandled rejection.
    const settled = () => { this.tasks.delete(pending); this.tasksByKey.delete(key); };
    void pending.then(settled, settled);
    return pending;
  }

  async retryTasks() {
    await Promise.all([...this.taskFailures].map(([key, work]) => this.task(key, work)));
  }

  discardFailedTasks() { this.taskFailures.clear(); }

  async flush(): Promise<void> {
    // Tasks may produce editor updates (or other tasks); wait until the set is empty.
    while (this.tasks.size) await Promise.all([...this.tasks]);
    if (this.taskFailures.size) throw new Error("image_upload_pending");
    do { await this.save(); } while (this.dirty);
  }
}

export interface NoteDraft {
  version: 1;
  title: string;
  doc: string;
  text: string;
  markdown: string;
  blobs: string[];
  at: number;
}

export function readDraft(raw: string | null): NoteDraft | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw);
    if (value.version !== 1 || typeof value.title !== "string" || typeof value.doc !== "string"
      || typeof value.text !== "string" || typeof value.markdown !== "string"
      || !Array.isArray(value.blobs) || !value.blobs.every((h: unknown) => typeof h === "string" && /^[0-9a-f]{64}$/.test(h))
      || typeof value.at !== "number" || !Number.isFinite(value.at)) return null;
    const doc = JSON.parse(value.doc);
    return doc?.type === "doc" ? value : null;
  } catch { return null; }
}

/** DB commit timestamps cannot order unsaved input; compare only draft revisions' clocks. */
export function recoveryDraft(local: NoteDraft | null, native: NoteDraft | null, localAfter: number | null = 0): NoteDraft | null {
  // WebView may lose the latest removeItem on process death. A native commit
  // watermark prevents that older local snapshot from overwriting a saved DB.
  if (localAfter === null || (local && local.at <= localAfter)) local = null;
  if (!local) return native;
  if (!native) return local;
  return local.at > native.at ? local : native;
}
