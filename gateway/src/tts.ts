import { createHash } from "node:crypto";
import type { GatewayConfig } from "./config.ts";
import type { GatewayDb } from "./db.ts";
import type { AssetStore } from "./storage.ts";

function buildSilentWav(durationMs = 250, sampleRate = 24000): Uint8Array {
  const samples = Math.max(1, Math.floor((sampleRate * durationMs) / 1000));
  const dataSize = samples * 2;
  const buf = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buf);
  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, dataSize, true);
  return new Uint8Array(buf);
}

export class TtsGateway {
  constructor(
    private readonly config: GatewayConfig,
    private readonly db: GatewayDb,
    private readonly assets: AssetStore,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async health() {
    if (this.config.ttsMock) {
      return { ok: true, state: "ready", provider: "kokoro-mock" };
    }
    try {
      const res = await this.fetchImpl(`${this.config.kokoroUrl}/health`, {
        signal: AbortSignal.timeout(3000),
      });
      const json = await res.json().catch(() => ({}));
      return { ok: res.ok, status: res.status, ...json };
    } catch (err) {
      return { ok: false, state: "offline", detail: err instanceof Error ? err.message : String(err) };
    }
  }

  async voices() {
    if (this.config.ttsMock) {
      return {
        voices: [
          { id: "af_heart", name: "Heart", language: "en-us", gender: "female" },
          { id: "am_michael", name: "Michael", language: "en-us", gender: "male" },
        ],
      };
    }
    const res = await this.fetchImpl(`${this.config.kokoroUrl}/voices`, {
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`Kokoro /voices HTTP ${res.status}`);
    return res.json();
  }

  async synthesize(input: { text: string; voice?: string; speed?: number; language?: string }): Promise<{
    wav: Uint8Array;
    cached: boolean;
    durationMs: number;
    sampleRate: number;
  }> {
    const started = Date.now();
    const voice = input.voice || "af_heart";
    const speed = typeof input.speed === "number" && input.speed > 0 ? input.speed : 1.0;
    const language = input.language || "en-us";
    const cacheKey = createHash("sha256")
      .update(`${voice}:${speed.toFixed(3)}:${language}:${input.text}`)
      .digest("hex");

    const hit = this.db.getTtsCache(cacheKey);
    if (hit) {
      const bytes = this.assets.get(hit.assetId);
      if (bytes) {
        this.db.addLog({
          jobId: null,
          service: "tts",
          provider: "kokoro-cache",
          model: voice,
          status: "succeeded",
          latencyMs: Date.now() - started,
          workerId: null,
          error: null,
        });
        return { wav: bytes, cached: true, durationMs: hit.durationMs, sampleRate: hit.sampleRate };
      }
    }

    try {
      let wav: Uint8Array;
      if (this.config.ttsMock) {
        wav = buildSilentWav(250, 24000);
      } else {
        const res = await this.fetchImpl(`${this.config.kokoroUrl}/synthesize`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            text: input.text,
            voice,
            speed,
            format: "wav",
            language,
          }),
          signal: AbortSignal.timeout(this.config.ttsTimeoutMs),
        });
        if (!res.ok) {
          throw new Error(`Kokoro /synthesize HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
        }
        wav = new Uint8Array(await res.arrayBuffer());
      }

      const { assetId } = this.assets.put(wav, "wav");
      const sampleRate = wav.length >= 28 ? new DataView(wav.buffer, wav.byteOffset).getUint32(24, true) : 24000;
      const byteRate = wav.length >= 32 ? new DataView(wav.buffer, wav.byteOffset).getUint32(28, true) : 48000;
      const durationMs = byteRate > 0 ? Math.round((Math.max(0, wav.byteLength - 44) / byteRate) * 1000) : 0;

      this.db.putTtsCache({ cacheKey, voice, speed, assetId, durationMs, sampleRate });
      this.db.addLog({
        jobId: null,
        service: "tts",
        provider: this.config.ttsMock ? "kokoro-mock" : "kokoro",
        model: voice,
        status: "succeeded",
        latencyMs: Date.now() - started,
        workerId: null,
        error: null,
      });
      return { wav, cached: false, durationMs, sampleRate };
    } catch (err) {
      this.db.addLog({
        jobId: null,
        service: "tts",
        provider: "kokoro",
        model: voice,
        status: "failed",
        latencyMs: Date.now() - started,
        workerId: null,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }
}
