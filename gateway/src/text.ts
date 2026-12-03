import type { GatewayConfig } from "./config.ts";
import type { GatewayDb } from "./db.ts";

type ChatPayload = {
  model?: string;
  messages?: unknown[];
  response_format?: { type?: string };
  [k: string]: unknown;
};

async function forwardChat(
  baseUrl: string,
  apiKey: string,
  body: ChatPayload,
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<Response> {
  return fetchImpl(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
}

function extractJsonObject(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      JSON.parse(trimmed);
      return trimmed;
    } catch {}
  }
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) {
    try {
      JSON.parse(fenced[1].trim());
      return fenced[1].trim();
    } catch {}
  }
  return null;
}

/**
 * Routes text inference to Strata (GGUF/OpenAI-compatible) with optional fallback LLM.
 * Cleans markdown-fenced JSON when structured output was requested.
 */
export async function handleChatCompletions(
  reqBody: ChatPayload,
  config: GatewayConfig,
  db: GatewayDb,
  fetchImpl: typeof fetch = fetch,
): Promise<{ status: number; body: unknown }> {
  const started = Date.now();
  const primaryModel = reqBody.model || config.strataDefaultModel;
  const attempts: { name: string; baseUrl: string; apiKey: string; model: string }[] = [
    { name: "strata", baseUrl: config.strataBaseUrl, apiKey: config.strataApiKey, model: primaryModel },
  ];
  if (config.textFallbackBaseUrl) {
    attempts.push({
      name: "fallback",
      baseUrl: config.textFallbackBaseUrl,
      apiKey: config.textFallbackApiKey,
      model: config.textFallbackModel || primaryModel,
    });
  }

  let lastStatus = 502;
  let lastError = "No text inference backend responded";

  for (const target of attempts) {
    try {
      const res = await forwardChat(
        target.baseUrl,
        target.apiKey,
        { ...reqBody, model: target.model, stream: false },
        config.textTimeoutMs,
        fetchImpl,
      );
      const text = await res.text();
      if (!res.ok) {
        lastStatus = res.status;
        lastError = `${target.name} HTTP ${res.status}: ${text.slice(0, 200)}`;
        continue;
      }

      const json = JSON.parse(text) as {
        choices?: { message?: { content?: string } }[];
        [k: string]: unknown;
      };
      const wantsJson = reqBody.response_format?.type === "json_object" || reqBody.response_format?.type === "json_schema";
      const content = json.choices?.[0]?.message?.content;
      if (wantsJson && typeof content === "string") {
        const cleaned = extractJsonObject(content);
        if (cleaned) {
          json.choices![0]!.message!.content = cleaned;
        }
      }

      db.addLog({
        jobId: null,
        service: "text",
        provider: target.name,
        model: target.model,
        status: "succeeded",
        latencyMs: Date.now() - started,
        workerId: null,
        error: null,
      });
      return { status: 200, body: json };
    } catch (err) {
      lastStatus = 502;
      lastError = `${target.name}: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  db.addLog({
    jobId: null,
    service: "text",
    provider: attempts[0]!.name,
    model: primaryModel,
    status: "failed",
    latencyMs: Date.now() - started,
    workerId: null,
    error: lastError,
  });
  return { status: lastStatus, body: { error: { message: lastError, type: "text_gateway_error" } } };
}
