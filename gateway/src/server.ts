import { createHash, timingSafeEqual } from "node:crypto";
import type { GatewayConfig } from "./config.ts";
import { GatewayDb, type WorkerMode } from "./db.ts";
import { ImageGateway, type StagedRef } from "./image.ts";
import { KaggleClient } from "./kaggle.ts";
import { AssetStore } from "./storage.ts";
import { handleChatCompletions } from "./text.ts";
import { TtsGateway } from "./tts.ts";

function sha256Buf(s: string): Buffer {
  return createHash("sha256").update(s).digest();
}

function bearerMatches(req: Request, expected: string): boolean {
  const header = req.headers.get("authorization") ?? "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match?.[1] || !expected) return false;
  return timingSafeEqual(sha256Buf(match[1].trim()), sha256Buf(expected));
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function unauthorized(detail = "Unauthorized"): Response {
  return json({ error: { message: detail, type: "auth_error" } }, 401);
}

export type GatewayContext = {
  config: GatewayConfig;
  db: GatewayDb;
  assets: AssetStore;
  images: ImageGateway;
  tts: TtsGateway;
  kaggle: KaggleClient;
};

export function createGatewayContext(config: GatewayConfig, fetchImpl: typeof fetch = fetch): GatewayContext {
  const db = new GatewayDb(config.dbPath);
  const assets = new AssetStore(config.assetDir);
  const images = new ImageGateway(config, db, assets, fetchImpl);
  const tts = new TtsGateway(config, db, assets, fetchImpl);
  const kaggle = new KaggleClient(config, fetchImpl);
  return { config, db, assets, images, tts, kaggle };
}

export function createGatewayHandler(ctx: GatewayContext, fetchImpl: typeof fetch = fetch) {
  const { config, db, assets, images, tts, kaggle } = ctx;

  return async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    const path = url.pathname;
    const method = req.method.toUpperCase();

    try {
      // Public liveness probe (zero secrets)
      if (method === "GET" && path === "/health") {
        const workers = db.listSanitizedWorkers(config.workerStaleMs);
        return json({
          status: "ok",
          workersOnline: workers.filter((w) => w.status !== "offline").length,
          kaggleConfigured: kaggle.configured,
          ttsMock: config.ttsMock,
        });
      }

      // ── Worker-authenticated endpoints (/workers/*) ──
      if (path.startsWith("/workers/")) {
        if (!bearerMatches(req, config.workerToken)) {
          return unauthorized("Invalid worker token");
        }

        if (method === "POST" && path === "/workers/register") {
          const body = (await req.json()) as {
            id?: string;
            name?: string;
            mode?: WorkerMode;
            baseUrl?: string | null;
            authToken?: string | null;
            gpus?: number;
            models?: string[];
            maxConcurrent?: number;
          };
          const id = (body.id ?? "").trim() || crypto.randomUUID();
          const mode: WorkerMode = body.mode === "proxy" ? "proxy" : "pull";
          if (mode === "proxy" && !body.baseUrl) {
            return json({ error: { message: "baseUrl is required for proxy mode" } }, 400);
          }
          db.upsertWorker({
            id,
            name: (body.name ?? id).trim(),
            mode,
            baseUrl: body.baseUrl ?? null,
            authToken: body.authToken ?? null,
            gpus: Math.max(1, body.gpus ?? 1),
            models: Array.isArray(body.models) && body.models.length ? body.models : ["qwen-image-2.1-turbo"],
            maxConcurrent: Math.max(1, body.maxConcurrent ?? body.gpus ?? 1),
          });
          images.notifyPullWorkers();
          return json({ ok: true, id, mode });
        }

        if (method === "POST" && path === "/workers/heartbeat") {
          const body = (await req.json()) as { id?: string; activeJobs?: number };
          if (!body.id) return json({ error: { message: "id is required" } }, 400);
          db.touchWorker(body.id, body.activeJobs);
          return json({ ok: true });
        }

        if (method === "GET" && path === "/workers/next-job") {
          const workerId = url.searchParams.get("workerId") ?? "";
          if (!workerId) return json({ error: { message: "workerId query param is required" } }, 400);
          const waitMs = Math.min(25_000, Math.max(0, Number(url.searchParams.get("waitMs") ?? "15000")));
          const job = await images.claimJobForPullWorker(workerId, waitMs);
          if (!job) return new Response(null, { status: 204 });
          return json({
            id: job.id,
            kind: job.kind,
            model: job.model,
            prompt: job.prompt,
            size: job.size,
            payload: JSON.parse(job.payloadJson),
          });
        }

        const assetMatch = path.match(/^\/workers\/assets\/([a-f0-9]+\.[a-z0-9]+)$/i);
        if (method === "GET" && assetMatch?.[1]) {
          const bytes = assets.get(assetMatch[1]);
          if (!bytes) return json({ error: { message: "Asset not found" } }, 404);
          return new Response(bytes.slice(), { status: 200, headers: { "content-type": "application/octet-stream" } });
        }

        const completeMatch = path.match(/^\/workers\/jobs\/([^/]+)\/complete$/);
        if (method === "POST" && completeMatch?.[1]) {
          const jobId = completeMatch[1];
          const ctype = req.headers.get("content-type") ?? "";
          let workerId = url.searchParams.get("workerId") ?? "pull-worker";
          let pngBytes: Uint8Array;
          if (ctype.includes("application/json")) {
            const body = (await req.json()) as { workerId?: string; b64_json?: string };
            if (body.workerId) workerId = body.workerId;
            if (!body.b64_json) return json({ error: { message: "b64_json is required" } }, 400);
            pngBytes = new Uint8Array(Buffer.from(body.b64_json, "base64"));
          } else {
            pngBytes = new Uint8Array(await req.arrayBuffer());
          }
          images.completePullJob(jobId, workerId, pngBytes);
          return json({ ok: true });
        }

        const failMatch = path.match(/^\/workers\/jobs\/([^/]+)\/fail$/);
        if (method === "POST" && failMatch?.[1]) {
          const body = (await req.json().catch(() => ({}))) as { workerId?: string; error?: string };
          images.failPullJob(failMatch[1], body.workerId ?? null, body.error ?? "Worker failed");
          return json({ ok: true });
        }

        return json({ error: { message: "Not found" } }, 404);
      }

      // ── Client / OpenManga-authenticated endpoints ──
      if (!bearerMatches(req, config.gatewayApiKey)) {
        return unauthorized("Invalid gateway API key");
      }

      if (method === "GET" && path === "/v1/models") {
        const imgModels = images.listModels().map((id) => ({ id, object: "model", owned_by: "openmanga-gateway" }));
        const textModels = [{ id: config.strataDefaultModel, object: "model", owned_by: "strata-local" }];
        return json({ object: "list", data: [...imgModels, ...textModels] });
      }

      // Text inference
      if (method === "POST" && path === "/v1/chat/completions") {
        const body = (await req.json()) as Record<string, unknown>;
        const out = await handleChatCompletions(body, config, db, fetchImpl);
        return json(out.body, out.status);
      }

      // Image T2I
      if (method === "POST" && path === "/v1/images/generations") {
        const body = (await req.json()) as { model?: string; prompt?: string; size?: string; seed?: number };
        const prompt = (body.prompt ?? "").trim();
        if (!prompt) return json({ error: { message: "prompt is required" } }, 400);
        const result = await images.runSyncJob({
          kind: "image_gen",
          model: body.model || "qwen-image-2.1-turbo",
          prompt,
          size: body.size || "1024x1024",
          payload: { n: 1, seed: body.seed, references: [] },
        });
        return json({
          created: Math.floor(Date.now() / 1000),
          data: [{ b64_json: result.b64Json, revised_prompt: prompt }],
          gateway_job_id: result.jobId,
        });
      }

      // Image Edits / Multi-Reference Conditioning (OpenManga sends FormData image[] + optional mask)
      if (method === "POST" && path === "/v1/images/edits") {
        const form = await req.formData();
        const prompt = String(form.get("prompt") ?? "").trim();
        if (!prompt) return json({ error: { message: "prompt is required" } }, 400);
        const model = String(form.get("model") ?? "qwen-image-2.1-turbo");
        const size = String(form.get("size") ?? "1024x1024");

        const rawFiles = [...form.getAll("image[]"), ...form.getAll("image")];
        const references: StagedRef[] = [];
        for (const [idx, entry] of rawFiles.entries()) {
          if (entry instanceof Blob) {
            const bytes = new Uint8Array(await entry.arrayBuffer());
            const mime = entry.type || "image/png";
            const ext = mime.includes("webp") ? "webp" : mime.includes("jpeg") ? "jpg" : "png";
            const { assetId } = assets.put(bytes, ext);
            references.push({ assetId, mime, filename: `ref-${idx + 1}.${ext}` });
          }
        }
        let maskRef: StagedRef | null = null;
        const maskEntry = form.get("mask");
        if (maskEntry instanceof Blob) {
          const bytes = new Uint8Array(await maskEntry.arrayBuffer());
          const { assetId } = assets.put(bytes, "png");
          maskRef = { assetId, mime: "image/png", filename: "mask.png" };
        }

        const result = await images.runSyncJob({
          kind: "image_edit",
          model,
          prompt,
          size,
          payload: { n: 1, references, mask: maskRef },
        });
        return json({
          created: Math.floor(Date.now() / 1000),
          data: [{ b64_json: result.b64Json, revised_prompt: prompt }],
          gateway_job_id: result.jobId,
        });
      }

      // TTS (isolated Kokoro-82M)
      if (method === "GET" && path === "/tts/health") {
        return json(await tts.health());
      }
      if (method === "GET" && path === "/tts/voices") {
        return json(await tts.voices());
      }
      if (method === "POST" && (path === "/v1/audio/speech" || path === "/tts/synthesize")) {
        const body = (await req.json()) as { input?: string; text?: string; voice?: string; speed?: number; language?: string };
        const text = (body.text ?? body.input ?? "").trim();
        if (!text) return json({ error: { message: "text or input is required" } }, 400);
        const out = await tts.synthesize({ text, voice: body.voice, speed: body.speed, language: body.language });
        return new Response(out.wav.slice(), {
          status: 200,
          headers: {
            "content-type": "audio/wav",
            "x-tts-cached": String(out.cached),
            "x-tts-duration-ms": String(out.durationMs),
          },
        });
      }

      // Admin / Observability / Kaggle Management
      if (method === "GET" && path === "/admin/status") {
        return json({
          workers: db.listSanitizedWorkers(config.workerStaleMs),
          logs: db.recentLogs(20),
          kaggleConfigured: kaggle.configured,
        });
      }

      if (method === "GET" && path === "/admin/kaggle/kernels") {
        return json({ kernels: await kaggle.listMyKernels() });
      }

      const jobMatch = path.match(/^\/v1\/jobs\/([^/]+)$/);
      if (method === "GET" && jobMatch?.[1]) {
        const job = db.getImageJob(jobMatch[1]);
        if (!job) return json({ error: { message: "Job not found" } }, 404);
        return json(job);
      }

      return json({ error: { message: "Not found" } }, 404);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return json({ error: { message: msg, type: "gateway_error" } }, 500);
    }
  };
}
