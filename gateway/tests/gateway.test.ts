import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.ts";
import { createGatewayContext, createGatewayHandler } from "../src/server.ts";

const tempDirs: string[] = [];

function setupGateway(opts: {
  fetchImpl?: typeof fetch;
  ttsMock?: boolean;
  textFallbackBaseUrl?: string;
  kaggleToken?: string;
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "om-gw-test-"));
  tempDirs.push(dir);
  const config = loadConfig({
    dataDir: dir,
    gatewayApiKey: "client-secret-key",
    workerToken: "worker-secret-token",
    strataBaseUrl: "http://strata.local/v1",
    textFallbackBaseUrl: opts.textFallbackBaseUrl ?? "",
    textFallbackApiKey: "fb-key",
    textFallbackModel: "fb-model",
    kokoroUrl: "http://kokoro.local",
    ttsMock: opts.ttsMock ?? true,
    imageJobTimeoutMs: 5000,
    imageMaxAttempts: 2,
    kaggleToken: opts.kaggleToken ?? "KGAT_never_leak_this",
  });
  const ctx = createGatewayContext(config, opts.fetchImpl ?? fetch);
  const handler = createGatewayHandler(ctx, opts.fetchImpl ?? fetch);
  return { ctx, handler };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    rmSync(d, { recursive: true, force: true });
  }
});

describe("OpenManga Model Gateway", () => {
  test("enforces Bearer auth and never leaks secrets in /health or /admin/status", async () => {
    const { ctx, handler } = setupGateway();
    try {
      const h = await handler(new Request("http://gw/health"));
      expect(h.status).toBe(200);
      const hText = await h.text();
      expect(hText).not.toContain("KGAT_never_leak_this");
      expect(hText).not.toContain("client-secret-key");
      expect(hText).not.toContain("worker-secret-token");

      const unauth = await handler(new Request("http://gw/v1/models"));
      expect(unauth.status).toBe(401);

      const badWorker = await handler(
        new Request("http://gw/workers/register", {
          method: "POST",
          headers: { authorization: "Bearer client-secret-key" },
          body: "{}",
        }),
      );
      expect(badWorker.status).toBe(401);

      const admin = await handler(
        new Request("http://gw/admin/status", {
          headers: { authorization: "Bearer client-secret-key" },
        }),
      );
      expect(admin.status).toBe(200);
      const adminText = await admin.text();
      expect(adminText).not.toContain("KGAT_never_leak_this");
      expect(adminText).not.toContain("worker-secret-token");
    } finally {
      ctx.db.close();
    }
  });

  test("pull worker handles /v1/images/generations and multipart /v1/images/edits with references", async () => {
    const { ctx, handler } = setupGateway();
    try {
      const reg = await handler(
        new Request("http://gw/workers/register", {
          method: "POST",
          headers: { authorization: "Bearer worker-secret-token", "content-type": "application/json" },
          body: JSON.stringify({ id: "k-t4", name: "Kaggle T4x2", mode: "pull", gpus: 2, maxConcurrent: 2 }),
        }),
      );
      expect(reg.status).toBe(200);

      // Start an image_edit request with 2 reference blobs (matching OpenManga FormData shape)
      const form = new FormData();
      form.set("model", "qwen-image-2.1-turbo");
      form.set("prompt", "Hero standing in rain wearing blue jacket");
      form.set("size", "1792x1024");
      form.append("image[]", new Blob([new Uint8Array([1, 2, 3, 4])], { type: "image/png" }), "ref-1.png");
      form.append("image[]", new Blob([new Uint8Array([5, 6, 7, 8])], { type: "image/webp" }), "ref-2.webp");

      const clientPromise = handler(
        new Request("http://gw/v1/images/edits", {
          method: "POST",
          headers: { authorization: "Bearer client-secret-key" },
          body: form,
        }),
      );

      // Pull worker claims job, downloads staged reference asset, and completes job
      const claimRes = await handler(
        new Request("http://gw/workers/next-job?workerId=k-t4&waitMs=2000", {
          headers: { authorization: "Bearer worker-secret-token" },
        }),
      );
      expect(claimRes.status).toBe(200);
      const job = (await claimRes.json()) as {
        id: string;
        kind: string;
        payload: { references: { assetId: string }[] };
      };
      expect(job.kind).toBe("image_edit");
      expect(job.payload.references).toHaveLength(2);

      const refAsset = await handler(
        new Request(`http://gw/workers/assets/${job.payload.references[0]!.assetId}`, {
          headers: { authorization: "Bearer worker-secret-token" },
        }),
      );
      expect(refAsset.status).toBe(200);
      expect(new Uint8Array(await refAsset.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]));

      const fakePng = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
      const completeRes = await handler(
        new Request(`http://gw/workers/jobs/${job.id}/complete?workerId=k-t4`, {
          method: "POST",
          headers: { authorization: "Bearer worker-secret-token", "content-type": "application/octet-stream" },
          body: fakePng,
        }),
      );
      expect(completeRes.status).toBe(200);

      const clientRes = await clientPromise;
      expect(clientRes.status).toBe(200);
      const clientJson = (await clientRes.json()) as { data: { b64_json: string }[]; gateway_job_id: string };
      expect(clientJson.data[0]!.b64_json).toBe(Buffer.from(fakePng).toString("base64"));

      const persisted = await handler(
        new Request(`http://gw/v1/jobs/${clientJson.gateway_job_id}`, {
          headers: { authorization: "Bearer client-secret-key" },
        }),
      );
      const jobRow = (await persisted.json()) as { status: string; attempts: number };
      expect(jobRow.status).toBe("succeeded");
      expect(jobRow.attempts).toBe(1);
    } finally {
      ctx.db.close();
    }
  });

  test("retries failed proxy worker job on a second healthy worker", async () => {
    const fakePngB64 = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString("base64");
    const mockFetch = (async (input: string | URL) => {
      const url = String(input);
      if (url.startsWith("http://worker-bad.local")) {
        return new Response("CUDA OOM", { status: 500 });
      }
      if (url.startsWith("http://worker-good.local")) {
        return new Response(JSON.stringify({ data: [{ b64_json: fakePngB64 }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("Not found", { status: 404 });
    }) as typeof fetch;

    const { ctx, handler } = setupGateway({ fetchImpl: mockFetch });
    try {
      // Register w-good first, then w-bad slightly later so ORDER BY created_at DESC tries w-bad first
      await handler(
        new Request("http://gw/workers/register", {
          method: "POST",
          headers: { authorization: "Bearer worker-secret-token", "content-type": "application/json" },
          body: JSON.stringify({ id: "w-good", name: "Good", mode: "proxy", baseUrl: "http://worker-good.local", authToken: "t2" }),
        }),
      );
      await Bun.sleep(5);
      await handler(
        new Request("http://gw/workers/register", {
          method: "POST",
          headers: { authorization: "Bearer worker-secret-token", "content-type": "application/json" },
          body: JSON.stringify({ id: "w-bad", name: "Bad", mode: "proxy", baseUrl: "http://worker-bad.local", authToken: "t1" }),
        }),
      );

      const res = await handler(
        new Request("http://gw/v1/images/generations", {
          method: "POST",
          headers: { authorization: "Bearer client-secret-key", "content-type": "application/json" },
          body: JSON.stringify({ prompt: "Manga panel of Tokyo rooftop", size: "1024x1024" }),
        }),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: { b64_json: string }[]; gateway_job_id: string };
      expect(body.data[0]!.b64_json).toBe(fakePngB64);

      const job = ctx.db.getImageJob(body.gateway_job_id)!;
      expect(job.status).toBe("succeeded");
      expect(job.attempts).toBe(2);
      expect(job.workerId).toBe("w-good");
    } finally {
      ctx.db.close();
    }
  });

  test("routes text to Strata, strips fenced JSON, and falls back when Strata is down", async () => {
    let callCount = 0;
    const mockFetch = (async (input: string | URL) => {
      callCount++;
      const url = String(input);
      if (url.startsWith("http://strata.local")) {
        return new Response("Strata offline", { status: 503 });
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '```json\n{"chapters":[{"title":"Ch 1"}]}\n```' } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    const { ctx, handler } = setupGateway({
      fetchImpl: mockFetch,
      textFallbackBaseUrl: "http://fallback.local/v1",
    });
    try {
      const res = await handler(
        new Request("http://gw/v1/chat/completions", {
          method: "POST",
          headers: { authorization: "Bearer client-secret-key", "content-type": "application/json" },
          body: JSON.stringify({
            messages: [{ role: "user", content: "Analyze story" }],
            response_format: { type: "json_object" },
          }),
        }),
      );
      expect(res.status).toBe(200);
      expect(callCount).toBe(2);
      const json = (await res.json()) as { choices: { message: { content: string } }[] };
      expect(json.choices[0]!.message.content).toBe('{"chapters":[{"title":"Ch 1"}]}');
    } finally {
      ctx.db.close();
    }
  });

  test("caches Kokoro TTS output by voice, speed, language, and text", async () => {
    const { ctx, handler } = setupGateway({ ttsMock: true });
    try {
      const req1 = await handler(
        new Request("http://gw/v1/audio/speech", {
          method: "POST",
          headers: { authorization: "Bearer client-secret-key", "content-type": "application/json" },
          body: JSON.stringify({ text: "Chapter one begins.", voice: "af_heart", speed: 1.0 }),
        }),
      );
      expect(req1.status).toBe(200);
      expect(req1.headers.get("x-tts-cached")).toBe("false");
      const wav1 = new Uint8Array(await req1.arrayBuffer());
      expect(String.fromCharCode(...wav1.slice(0, 4))).toBe("RIFF");

      const req2 = await handler(
        new Request("http://gw/v1/audio/speech", {
          method: "POST",
          headers: { authorization: "Bearer client-secret-key", "content-type": "application/json" },
          body: JSON.stringify({ text: "Chapter one begins.", voice: "af_heart", speed: 1.0 }),
        }),
      );
      expect(req2.status).toBe(200);
      expect(req2.headers.get("x-tts-cached")).toBe("true");
    } finally {
      ctx.db.close();
    }
  });
});
