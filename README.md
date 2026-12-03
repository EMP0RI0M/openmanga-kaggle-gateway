# OpenManga Model Gateway & Kaggle GPU Worker

Self-hosted Model Gateway (`gateway/`) and dual-T4 Kaggle worker notebook (`qwen21_openmanga_kaggle.ipynb`) built for [OpenManga](https://github.com/pr0h0/OpenManga).

## Architecture

* **`gateway/` (Bun + TypeScript + `bun:sqlite`):**
  * **Text Inference (`/v1/chat/completions`):** Routes to local Strata (GGUF/OpenAI-compatible) with automatic JSON fence stripping and optional fallback LLM routing.
  * **Image Generation & Multi-Ref Edits (`/v1/images/generations`, `/v1/images/edits`, `/v1/models`):** Persistent SQLite job queue (`image_jobs`), staged reference asset store (`data/assets/`), retry/failover across workers, and generation latency logs (`generation_logs`).
  * **Isolated TTS (`/v1/audio/speech`, `/tts/health`, `/tts/voices`):** Routes strictly to local Kokoro-82M (isolated from GPU image workers) with SHA-256 WAV caching (`tts_cache`).
  * **GPU Worker Management (`/workers/*`):** Supports both outbound **pull workers** (`GET /workers/next-job` + `/workers/jobs/:id/complete`) and registered **proxy workers**, plus server-side Kaggle API integration (`/admin/kaggle/kernels` via `~/.kaggle/access_token` or `KAGGLE_API_TOKEN`, never exposed to clients).
* **`qwen21_openmanga_kaggle.ipynb` (Kaggle Dual-T4 Notebook):**
  * Runs `Qwen-Image 2.1 Turbo` (`diffusers` `QwenImage21Pipeline` + `Q4_K_M` GGUF + 4-bit `Qwen3-VL-8B-Instruct`) across two independent T4 GPUs.
  * **Step 4** automatically selects **Pull Mode** (if `GATEWAY_URL` + `GATEWAY_WORKER_TOKEN` are set in Kaggle Secrets) or **Standalone Tunnel Mode** (`trycloudflare.com` with `OPENMANGA_API_TOKEN`).

## Running the Model Gateway

```bash
cd gateway
cp .env.example .env   # set GATEWAY_API_KEY, GATEWAY_WORKER_TOKEN, STRATA_BASE_URL, KOKORO_URL
bun test tests         # run unit & integration tests
bun --env-file=.env run src/index.ts
```

## Connecting OpenManga

In OpenManga (`AI_ALLOW_PRIVATE_BASE_URLS=true`), under **Account → AI providers → OpenAI-compatible (custom URL)**:
* **Base URL:** `http://127.0.0.1:8787/v1` (or your gateway's private address)
* **API Key:** `GATEWAY_API_KEY` from `gateway/.env`
* **Image Model:** `qwen-image-2.1-turbo`
* **Text Model:** your configured Strata model (e.g. `qwen3-next`)

## License Notice

Gateway and notebook code are open-source; downloaded runtime weights (`Qwen/Qwen-Image-2.1-Turbo`, `Qwen/Qwen3-VL-8B-Instruct`) remain governed by their upstream licenses (**Qwen Research License — non-commercial**). Use Apache-2.0 / commercial-friendly checkpoints (e.g., FLUX.2 Klein 4B, SDXL) for commercial YouTube production.
