import type { GatewayConfig } from "./config.ts";
import type { GatewayDb, ImageJobRow, JobKind } from "./db.ts";
import type { AssetStore } from "./storage.ts";

export type StagedRef = {
  assetId: string;
  mime: string;
  filename: string;
};

export type ImageJobPayload = {
  n: number;
  seed?: number;
  references: StagedRef[];
  mask?: StagedRef | null;
};

type Waiter = {
  resolve: (b64: string) => void;
  reject: (err: Error) => void;
};

export class ImageGateway {
  private readonly waiters = new Map<string, Waiter>();
  private readonly pullWaiters: ((hasWork: boolean) => void)[] = [];

  constructor(
    private readonly config: GatewayConfig,
    private readonly db: GatewayDb,
    private readonly assets: AssetStore,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  listModels(): string[] {
    const models = new Set<string>(["qwen-image-2.1-turbo"]);
    for (const w of this.db.listSanitizedWorkers(this.config.workerStaleMs)) {
      if (w.status !== "offline") {
        for (const m of w.models) models.add(m);
      }
    }
    return [...models];
  }

  /** Enqueues an image job, dispatches to proxy workers if online, and waits for completion. */
  async runSyncJob(input: {
    kind: JobKind;
    model: string;
    prompt: string;
    size: string;
    payload: ImageJobPayload;
  }): Promise<{ jobId: string; b64Json: string; workerId: string | null }> {
    const jobId = crypto.randomUUID();
    const started = Date.now();
    this.db.createImageJob({
      id: jobId,
      kind: input.kind,
      model: input.model,
      prompt: input.prompt,
      size: input.size,
      payloadJson: JSON.stringify(input.payload),
      maxAttempts: this.config.imageMaxAttempts,
    });

    const waitPromise = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.waiters.delete(jobId)) {
          this.db.failOrRequeueImageJob(jobId, null, "Timed out waiting for GPU worker");
          reject(new Error(`Image job ${jobId} timed out after ${this.config.imageJobTimeoutMs}ms`));
        }
      }, this.config.imageJobTimeoutMs);

      this.waiters.set(jobId, {
        resolve: (b64) => {
          clearTimeout(timer);
          resolve(b64);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
    });

    // Wake pull workers and attempt immediate proxy dispatch
    this.notifyPullWorkers();
    void this.pumpProxyQueue();

    const b64Json = await waitPromise;
    const finalJob = this.db.getImageJob(jobId);
    this.db.addLog({
      jobId,
      service: "image",
      provider: finalJob?.workerId ?? "worker",
      model: input.model,
      status: "succeeded",
      latencyMs: Date.now() - started,
      workerId: finalJob?.workerId ?? null,
      error: null,
    });
    return { jobId, b64Json, workerId: finalJob?.workerId ?? null };
  }

  /** Pull workers call this to claim work, optionally waiting briefly (long-poll) for a job. */
  async claimJobForPullWorker(workerId: string, waitMs = 15_000): Promise<ImageJobRow | null> {
    this.db.touchWorker(workerId);
    const immediate = this.db.claimNextPullJob(workerId);
    if (immediate) return immediate;
    if (waitMs <= 0) return null;

    await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        const idx = this.pullWaiters.indexOf(onSignal);
        if (idx >= 0) this.pullWaiters.splice(idx, 1);
        resolve(false);
      }, Math.min(waitMs, 25_000));

      const onSignal = (hasWork: boolean) => {
        clearTimeout(timer);
        resolve(hasWork);
      };
      this.pullWaiters.push(onSignal);
    });

    return this.db.claimNextPullJob(workerId);
  }

  completePullJob(jobId: string, workerId: string, pngBytes: Uint8Array) {
    const { assetId } = this.assets.put(pngBytes, "png");
    this.db.completeImageJob(jobId, workerId, assetId);
    const waiter = this.waiters.get(jobId);
    if (waiter) {
      this.waiters.delete(jobId);
      waiter.resolve(Buffer.from(pngBytes).toString("base64"));
    }
  }

  failPullJob(jobId: string, workerId: string | null, error: string) {
    const outcome = this.db.failOrRequeueImageJob(jobId, workerId, error);
    if (outcome === "requeued") {
      this.notifyPullWorkers();
      void this.pumpProxyQueue();
      return;
    }
    this.db.addLog({
      jobId,
      service: "image",
      provider: workerId ?? "worker",
      model: this.db.getImageJob(jobId)?.model ?? "unknown",
      status: "failed",
      latencyMs: 0,
      workerId,
      error,
    });
    const waiter = this.waiters.get(jobId);
    if (waiter) {
      this.waiters.delete(jobId);
      waiter.reject(new Error(error));
    }
  }

  notifyPullWorkers() {
    while (this.pullWaiters.length > 0) {
      const fn = this.pullWaiters.shift();
      fn?.(true);
    }
  }

  private async pumpProxyQueue() {
    for (;;) {
      const workers = this.db
        .listWorkers(this.config.workerStaleMs)
        .filter((w) => w.mode === "proxy" && w.status !== "offline" && w.baseUrl && w.activeJobs < w.maxConcurrent);
      if (workers.length === 0) return;

      const chosen = workers.sort((a, b) => a.activeJobs - b.activeJobs)[0]!;
      const job = this.db.claimNextPullJob(chosen.id);
      if (!job) return;

      void this.executeOnProxyWorker(job, chosen);
    }
  }

  private async executeOnProxyWorker(
    job: ImageJobRow,
    worker: { id: string; baseUrl: string | null; authToken: string | null },
  ) {
    try {
      const baseUrl = worker.baseUrl!.replace(/\/$/, "");
      const payload = JSON.parse(job.payloadJson) as ImageJobPayload;
      const headers: Record<string, string> = {};
      if (worker.authToken) headers.authorization = `Bearer ${worker.authToken}`;

      let res: Response;
      if (job.kind === "image_gen") {
        res = await this.fetchImpl(`${baseUrl}/v1/images/generations`, {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({
            model: job.model,
            prompt: job.prompt,
            n: 1,
            size: job.size,
            ...(typeof payload.seed === "number" ? { seed: payload.seed } : {}),
          }),
          signal: AbortSignal.timeout(this.config.imageJobTimeoutMs),
        });
      } else {
        const form = new FormData();
        form.set("model", job.model);
        form.set("prompt", job.prompt);
        form.set("size", job.size);
        form.set("n", "1");
        for (const ref of payload.references) {
          const bytes = this.assets.get(ref.assetId);
          if (!bytes) throw new Error(`Missing staged reference asset ${ref.assetId}`);
          form.append("image[]", new Blob([bytes.slice()], { type: ref.mime }), ref.filename);
        }
        if (payload.mask) {
          const maskBytes = this.assets.get(payload.mask.assetId);
          if (maskBytes) form.set("mask", new Blob([maskBytes.slice()], { type: payload.mask.mime }), payload.mask.filename);
        }
        res = await this.fetchImpl(`${baseUrl}/v1/images/edits`, {
          method: "POST",
          headers,
          body: form,
          signal: AbortSignal.timeout(this.config.imageJobTimeoutMs),
        });
      }

      const text = await res.text();
      if (!res.ok) {
        throw new Error(`Proxy worker ${worker.id} HTTP ${res.status}: ${text.slice(0, 200)}`);
      }
      const json = JSON.parse(text) as { data?: { b64_json?: string }[] };
      const b64 = json.data?.[0]?.b64_json;
      if (!b64) throw new Error(`Proxy worker ${worker.id} returned no b64_json`);
      const pngBytes = new Uint8Array(Buffer.from(b64, "base64"));
      this.completePullJob(job.id, worker.id, pngBytes);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Mark proxy worker offline on network/5xx errors so retry routes to a healthy worker if present
      if (/fetch|connect|timeout|HTTP 5\d\d/i.test(msg)) {
        this.db.markWorkerOffline(worker.id);
      }
      this.failPullJob(job.id, worker.id, msg);
    }
  }
}
