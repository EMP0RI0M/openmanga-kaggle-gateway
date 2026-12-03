import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type WorkerMode = "pull" | "proxy";
export type WorkerStatus = "online" | "busy" | "offline";
export type JobStatus = "queued" | "running" | "succeeded" | "failed";
export type JobKind = "image_gen" | "image_edit";

export type WorkerRow = {
  id: string;
  name: string;
  mode: WorkerMode;
  baseUrl: string | null;
  gpus: number;
  models: string[];
  status: WorkerStatus;
  activeJobs: number;
  maxConcurrent: number;
  lastHeartbeatAt: number;
  createdAt: number;
};

export type ImageJobRow = {
  id: string;
  kind: JobKind;
  model: string;
  prompt: string;
  size: string;
  payloadJson: string;
  status: JobStatus;
  attempts: number;
  maxAttempts: number;
  workerId: string | null;
  resultAssetId: string | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
};

export type GenerationLogRow = {
  id: string;
  jobId: string | null;
  service: "text" | "image" | "tts";
  provider: string;
  model: string;
  status: "succeeded" | "failed";
  latencyMs: number;
  workerId: string | null;
  error: string | null;
  createdAt: number;
};

export class GatewayDb {
  readonly db: Database;

  constructor(dbPath: string) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath, { create: true });
    this.db.run("PRAGMA journal_mode = WAL;");
    this.db.run("PRAGMA busy_timeout = 5000;");
    this.migrate();
  }

  private migrate() {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS workers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        mode TEXT NOT NULL,
        base_url TEXT,
        auth_token TEXT,
        gpus INTEGER NOT NULL DEFAULT 1,
        models_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'online',
        active_jobs INTEGER NOT NULL DEFAULT 0,
        max_concurrent INTEGER NOT NULL DEFAULT 1,
        last_heartbeat_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS image_jobs (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        model TEXT NOT NULL,
        prompt TEXT NOT NULL,
        size TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 2,
        worker_id TEXT,
        result_asset_id TEXT,
        error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_image_jobs_status ON image_jobs(status, created_at);

      CREATE TABLE IF NOT EXISTS generation_logs (
        id TEXT PRIMARY KEY,
        job_id TEXT,
        service TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        status TEXT NOT NULL,
        latency_ms INTEGER NOT NULL,
        worker_id TEXT,
        error TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tts_cache (
        cache_key TEXT PRIMARY KEY,
        voice TEXT NOT NULL,
        speed REAL NOT NULL,
        asset_id TEXT NOT NULL,
        duration_ms INTEGER NOT NULL,
        sample_rate INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
  }

  upsertWorker(input: {
    id: string;
    name: string;
    mode: WorkerMode;
    baseUrl?: string | null;
    authToken?: string | null;
    gpus: number;
    models: string[];
    maxConcurrent: number;
  }) {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO workers (id, name, mode, base_url, auth_token, gpus, models_json, status, active_jobs, max_concurrent, last_heartbeat_at, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'online', 0, ?8, ?9, ?9)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           mode = excluded.mode,
           base_url = excluded.base_url,
           auth_token = COALESCE(excluded.auth_token, workers.auth_token),
           gpus = excluded.gpus,
           models_json = excluded.models_json,
           max_concurrent = excluded.max_concurrent,
           status = 'online',
           last_heartbeat_at = excluded.last_heartbeat_at`,
      )
      .run(
        input.id,
        input.name,
        input.mode,
        input.baseUrl ?? null,
        input.authToken ?? null,
        input.gpus,
        JSON.stringify(input.models),
        input.maxConcurrent,
        now,
      );
  }

  touchWorker(id: string, activeJobs?: number) {
    const now = Date.now();
    if (typeof activeJobs === "number") {
      this.db
        .prepare("UPDATE workers SET last_heartbeat_at = ?1, active_jobs = ?2, status = 'online' WHERE id = ?3")
        .run(now, activeJobs, id);
      return;
    }
    this.db.prepare("UPDATE workers SET last_heartbeat_at = ?1, status = 'online' WHERE id = ?2").run(now, id);
  }

  markWorkerOffline(id: string) {
    this.db.prepare("UPDATE workers SET status = 'offline', active_jobs = 0 WHERE id = ?1").run(id);
  }

  listWorkers(staleMs: number): (WorkerRow & { authToken: string | null })[] {
    const cutoff = Date.now() - staleMs;
    const rows = this.db
      .prepare("SELECT * FROM workers ORDER BY created_at DESC")
      .all() as Record<string, unknown>[];
    return rows.map((r) => {
      const last = Number(r.last_heartbeat_at);
      const stale = last < cutoff;
      return {
        id: String(r.id),
        name: String(r.name),
        mode: r.mode as WorkerMode,
        baseUrl: r.base_url ? String(r.base_url) : null,
        authToken: r.auth_token ? String(r.auth_token) : null,
        gpus: Number(r.gpus),
        models: JSON.parse(String(r.models_json || "[]")) as string[],
        status: stale ? "offline" : (r.status as WorkerStatus),
        activeJobs: Number(r.active_jobs),
        maxConcurrent: Number(r.max_concurrent),
        lastHeartbeatAt: last,
        createdAt: Number(r.created_at),
      };
    });
  }

  /** Never returns authToken to HTTP callers. */
  listSanitizedWorkers(staleMs: number): WorkerRow[] {
    return this.listWorkers(staleMs).map(({ authToken: _ignored, ...rest }) => rest);
  }

  createImageJob(input: {
    id: string;
    kind: JobKind;
    model: string;
    prompt: string;
    size: string;
    payloadJson: string;
    maxAttempts: number;
  }) {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO image_jobs (id, kind, model, prompt, size, payload_json, status, attempts, max_attempts, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'queued', 0, ?7, ?8, ?8)`,
      )
      .run(input.id, input.kind, input.model, input.prompt, input.size, input.payloadJson, input.maxAttempts, now);
  }

  getImageJob(id: string): ImageJobRow | null {
    const r = this.db.prepare("SELECT * FROM image_jobs WHERE id = ?1").get(id) as Record<string, unknown> | null;
    if (!r) return null;
    return this.mapJob(r);
  }

  /** Atomically claims the oldest queued job for a pull worker. */
  claimNextPullJob(workerId: string): ImageJobRow | null {
    const tx = this.db.transaction(() => {
      const candidate = this.db
        .prepare("SELECT * FROM image_jobs WHERE status = 'queued' ORDER BY created_at ASC LIMIT 1")
        .get() as Record<string, unknown> | null;
      if (!candidate) return null;
      const now = Date.now();
      const updated = this.db
        .prepare(
          `UPDATE image_jobs
           SET status = 'running', attempts = attempts + 1, worker_id = ?1, updated_at = ?2
           WHERE id = ?3 AND status = 'queued'`,
        )
        .run(workerId, now, String(candidate.id));
      if (updated.changes === 0) return null;
      this.db.prepare("UPDATE workers SET active_jobs = active_jobs + 1, last_heartbeat_at = ?1 WHERE id = ?2").run(now, workerId);
      return this.getImageJob(String(candidate.id));
    });
    return tx();
  }

  markJobRunning(jobId: string, workerId: string): ImageJobRow | null {
    const now = Date.now();
    this.db
      .prepare(
        "UPDATE image_jobs SET status = 'running', attempts = attempts + 1, worker_id = ?1, updated_at = ?2 WHERE id = ?3",
      )
      .run(workerId, now, jobId);
    return this.getImageJob(jobId);
  }

  completeImageJob(jobId: string, workerId: string | null, assetId: string) {
    const now = Date.now();
    this.db
      .prepare("UPDATE image_jobs SET status = 'succeeded', result_asset_id = ?1, error = NULL, updated_at = ?2 WHERE id = ?3")
      .run(assetId, now, jobId);
    if (workerId) {
      this.db
        .prepare("UPDATE workers SET active_jobs = MAX(0, active_jobs - 1), last_heartbeat_at = ?1 WHERE id = ?2")
        .run(now, workerId);
    }
  }

  failOrRequeueImageJob(jobId: string, workerId: string | null, error: string): "requeued" | "failed" {
    const now = Date.now();
    const job = this.getImageJob(jobId);
    if (workerId) {
      this.db
        .prepare("UPDATE workers SET active_jobs = MAX(0, active_jobs - 1), last_heartbeat_at = ?1 WHERE id = ?2")
        .run(now, workerId);
    }
    if (job && job.attempts < job.maxAttempts) {
      this.db
        .prepare("UPDATE image_jobs SET status = 'queued', worker_id = NULL, error = ?1, updated_at = ?2 WHERE id = ?3")
        .run(error.slice(0, 500), now, jobId);
      return "requeued";
    }
    this.db
      .prepare("UPDATE image_jobs SET status = 'failed', error = ?1, updated_at = ?2 WHERE id = ?3")
      .run(error.slice(0, 500), now, jobId);
    return "failed";
  }

  addLog(entry: Omit<GenerationLogRow, "id" | "createdAt">) {
    this.db
      .prepare(
        `INSERT INTO generation_logs (id, job_id, service, provider, model, status, latency_ms, worker_id, error, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)`,
      )
      .run(
        crypto.randomUUID(),
        entry.jobId,
        entry.service,
        entry.provider,
        entry.model,
        entry.status,
        entry.latencyMs,
        entry.workerId,
        entry.error ? entry.error.slice(0, 500) : null,
        Date.now(),
      );
  }

  recentLogs(limit = 50): GenerationLogRow[] {
    const rows = this.db
      .prepare("SELECT * FROM generation_logs ORDER BY created_at DESC LIMIT ?1")
      .all(limit) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      jobId: r.job_id ? String(r.job_id) : null,
      service: r.service as GenerationLogRow["service"],
      provider: String(r.provider),
      model: String(r.model),
      status: r.status as GenerationLogRow["status"],
      latencyMs: Number(r.latency_ms),
      workerId: r.worker_id ? String(r.worker_id) : null,
      error: r.error ? String(r.error) : null,
      createdAt: Number(r.created_at),
    }));
  }

  getTtsCache(cacheKey: string) {
    return this.db
      .prepare("SELECT asset_id AS assetId, duration_ms AS durationMs, sample_rate AS sampleRate FROM tts_cache WHERE cache_key = ?1")
      .get(cacheKey) as { assetId: string; durationMs: number; sampleRate: number } | null;
  }

  putTtsCache(input: { cacheKey: string; voice: string; speed: number; assetId: string; durationMs: number; sampleRate: number }) {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO tts_cache (cache_key, voice, speed, asset_id, duration_ms, sample_rate, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
      )
      .run(input.cacheKey, input.voice, input.speed, input.assetId, input.durationMs, input.sampleRate, Date.now());
  }

  private mapJob(r: Record<string, unknown>): ImageJobRow {
    return {
      id: String(r.id),
      kind: r.kind as JobKind,
      model: String(r.model),
      prompt: String(r.prompt),
      size: String(r.size),
      payloadJson: String(r.payload_json),
      status: r.status as JobStatus,
      attempts: Number(r.attempts),
      maxAttempts: Number(r.max_attempts),
      workerId: r.worker_id ? String(r.worker_id) : null,
      resultAssetId: r.result_asset_id ? String(r.result_asset_id) : null,
      error: r.error ? String(r.error) : null,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  close() {
    this.db.close();
  }
}
