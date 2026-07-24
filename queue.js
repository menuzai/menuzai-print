// Print Queue — decides *when* each job runs. Persists every job to disk
// (via the same electron-store instance main.js already uses) so a crash or
// forced quit mid-print doesn't silently lose an order: on next start, any
// job left "pending" or "printing" from the previous session is picked back
// up. Serializes execution — one job at a time — since the Print Engine
// shares a single hidden BrowserWindow across jobs.
//
// This module only knows about job bookkeeping (status, attempts, retries).
// It has no idea what a "comanda" is — that's the Print Engine's job.

const crypto = require("crypto");

const MAX_ATTEMPTS = 3;
const RETRY_DELAY_MS = 1500;
const MAX_FINISHED_JOBS_KEPT = 100;
const STORE_KEY = "printQueue";

class PrintQueue {
  constructor(store, processJob) {
    this.store = store;
    this.processJob = processJob; // async (job) => true|false — must not throw for expected failures
    this.processing = false;
    this.onJobDoneCb = null;

    // Recovery: a job stuck in "printing" means the app died mid-print last
    // session — put it back at the front of the line instead of losing it.
    this.jobs = (this.store.get(STORE_KEY, [])).map((j) =>
      j.status === "printing" ? { ...j, status: "pending" } : j
    );
    this._persist();
  }

  enqueue(order, meta) {
    const job = {
      jobId: crypto.randomUUID(),
      orderId: order.id,
      order,
      meta, // { printerName, widthMm, restaurantName, itemsOverride? }
      attempts: [],
      status: "pending",
      createdAt: new Date().toISOString(),
      startedAt: null,
      finishedAt: null,
    };
    this.jobs.push(job);
    this._trim();
    this._persist();
    this._processNext();
    return job.jobId;
  }

  pendingCount() {
    return this.jobs.filter((j) => j.status === "pending" || j.status === "printing").length;
  }

  // Kick off processing of anything left pending from a previous session.
  resume() {
    this._processNext();
  }

  onJobDone(cb) {
    this.onJobDoneCb = cb;
  }

  _trim() {
    const finished = this.jobs.filter((j) => j.status === "success" || j.status === "failed");
    if (finished.length > MAX_FINISHED_JOBS_KEPT) {
      const drop = new Set(finished.slice(0, finished.length - MAX_FINISHED_JOBS_KEPT).map((j) => j.jobId));
      this.jobs = this.jobs.filter((j) => !drop.has(j.jobId));
    }
  }

  _persist() {
    this.store.set(STORE_KEY, this.jobs);
  }

  async _processNext() {
    if (this.processing) return;
    const job = this.jobs.find((j) => j.status === "pending");
    if (!job) return;

    this.processing = true;
    job.status = "printing";
    job.startedAt = new Date().toISOString();
    this._persist();

    let success = false;
    for (let attemptNumber = 1; attemptNumber <= MAX_ATTEMPTS && !success; attemptNumber++) {
      const attempt = { attemptNumber, startedAt: new Date().toISOString(), finishedAt: null, result: null, error: null };
      job.attempts.push(attempt);
      this._persist();

      try {
        success = await this.processJob(job);
        attempt.result = success ? "success" : "failed";
      } catch (err) {
        success = false;
        attempt.result = "failed";
        attempt.error = err?.message || String(err);
      }
      attempt.finishedAt = new Date().toISOString();
      this._persist();

      if (!success && attemptNumber < MAX_ATTEMPTS) {
        await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
      }
    }

    job.status = success ? "success" : "failed";
    job.finishedAt = new Date().toISOString();
    this._persist();
    this.processing = false;

    if (this.onJobDoneCb) this.onJobDoneCb(job);
    this._processNext();
  }
}

module.exports = { PrintQueue };
