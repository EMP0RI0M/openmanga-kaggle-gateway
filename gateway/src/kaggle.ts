import type { GatewayConfig } from "./config.ts";

/**
 * Server-side Kaggle API v1 client.
 * Reads token solely from GatewayConfig; never exposes tokens in responses or logs.
 */
export class KaggleClient {
  private readonly baseUrl = "https://www.kaggle.com/api/v1";

  constructor(
    private readonly config: GatewayConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  get configured(): boolean {
    return this.config.kaggleToken.length > 0;
  }

  async listMyKernels(): Promise<unknown[]> {
    if (!this.configured) {
      throw new Error("KAGGLE_API_TOKEN is not configured on the Model Gateway");
    }
    const res = await this.fetchImpl(`${this.baseUrl}/kernels/list?group=profile&page=1`, {
      headers: {
        authorization: `Bearer ${this.config.kaggleToken}`,
        "user-agent": "OpenManga-Gateway/1.0",
      },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      throw new Error(`Kaggle kernels/list HTTP ${res.status}`);
    }
    const raw = (await res.json()) as Record<string, unknown>[];
    return raw.map((k) => ({
      ref: k.ref ?? null,
      title: k.title ?? null,
      author: k.author ?? null,
      lastRunTime: k.lastRunTime ?? null,
      enableGpu: Boolean(k.enableGpu),
    }));
  }

  async kernelStatus(userName: string, kernelSlug: string): Promise<unknown> {
    if (!this.configured) {
      throw new Error("KAGGLE_API_TOKEN is not configured on the Model Gateway");
    }
    const url = `${this.baseUrl}/kernels/status?userName=${encodeURIComponent(userName)}&kernelSlug=${encodeURIComponent(kernelSlug)}`;
    const res = await this.fetchImpl(url, {
      headers: {
        authorization: `Bearer ${this.config.kaggleToken}`,
        "user-agent": "OpenManga-Gateway/1.0",
      },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      throw new Error(`Kaggle kernels/status HTTP ${res.status}`);
    }
    return res.json();
  }
}
