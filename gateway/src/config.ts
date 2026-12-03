import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export type GatewayConfig = {
  host: string;
  port: number;
  gatewayApiKey: string;
  workerToken: string;
  dataDir: string;
  dbPath: string;
  assetDir: string;
  // Text inference (Strata / OpenAI-compatible GGUF + optional fallback)
  strataBaseUrl: string;
  strataApiKey: string;
  strataDefaultModel: string;
  textFallbackBaseUrl: string;
  textFallbackApiKey: string;
  textFallbackModel: string;
  textTimeoutMs: number;
  // TTS (Kokoro-82M kept isolated from GPU image workers)
  kokoroUrl: string;
  ttsTimeoutMs: number;
  ttsMock: boolean;
  // Image queue & workers
  imageJobTimeoutMs: number;
  imageMaxAttempts: number;
  workerStaleMs: number;
  // Kaggle API (server-side only; never returned in API responses)
  kaggleToken: string;
};

function readKaggleToken(): string {
  const envTok = process.env.KAGGLE_API_TOKEN?.trim();
  if (envTok) return envTok;
  const tokenPath = process.env.KAGGLE_ACCESS_TOKEN_PATH ?? join(homedir(), ".kaggle", "access_token");
  if (existsSync(tokenPath)) {
    return readFileSync(tokenPath, "utf8").trim();
  }
  return "";
}

function intEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function loadConfig(overrides: Partial<GatewayConfig> = {}): GatewayConfig {
  const dataDir = resolve(overrides.dataDir ?? process.env.GATEWAY_DATA_DIR ?? "./data");
  return {
    host: overrides.host ?? process.env.GATEWAY_HOST ?? "127.0.0.1",
    port: overrides.port ?? intEnv("GATEWAY_PORT", 8787),
    gatewayApiKey: overrides.gatewayApiKey ?? process.env.GATEWAY_API_KEY ?? "dev-gateway-key",
    workerToken: overrides.workerToken ?? process.env.GATEWAY_WORKER_TOKEN ?? "dev-worker-token",
    dataDir,
    dbPath: overrides.dbPath ?? join(dataDir, "gateway.sqlite"),
    assetDir: overrides.assetDir ?? join(dataDir, "assets"),
    strataBaseUrl: (overrides.strataBaseUrl ?? process.env.STRATA_BASE_URL ?? "http://127.0.0.1:8080/v1").replace(
      /\/$/,
      "",
    ),
    strataApiKey: overrides.strataApiKey ?? process.env.STRATA_API_KEY ?? "local-strata",
    strataDefaultModel: overrides.strataDefaultModel ?? process.env.STRATA_DEFAULT_MODEL ?? "qwen3-next",
    textFallbackBaseUrl: (overrides.textFallbackBaseUrl ?? process.env.TEXT_FALLBACK_BASE_URL ?? "").replace(/\/$/, ""),
    textFallbackApiKey: overrides.textFallbackApiKey ?? process.env.TEXT_FALLBACK_API_KEY ?? "",
    textFallbackModel: overrides.textFallbackModel ?? process.env.TEXT_FALLBACK_MODEL ?? "",
    textTimeoutMs: overrides.textTimeoutMs ?? intEnv("TEXT_TIMEOUT_MS", 180_000),
    kokoroUrl: (overrides.kokoroUrl ?? process.env.KOKORO_URL ?? "http://127.0.0.1:8000").replace(/\/$/, ""),
    ttsTimeoutMs: overrides.ttsTimeoutMs ?? intEnv("TTS_TIMEOUT_MS", 120_000),
    ttsMock: overrides.ttsMock ?? process.env.TTS_MOCK === "true",
    imageJobTimeoutMs: overrides.imageJobTimeoutMs ?? intEnv("IMAGE_JOB_TIMEOUT_MS", 300_000),
    imageMaxAttempts: overrides.imageMaxAttempts ?? intEnv("IMAGE_MAX_ATTEMPTS", 2),
    workerStaleMs: overrides.workerStaleMs ?? intEnv("WORKER_STALE_MS", 90_000),
    kaggleToken: overrides.kaggleToken ?? readKaggleToken(),
  };
}
