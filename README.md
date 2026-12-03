# OpenManga Kaggle GPU Gateway

Ephemeral dual-T4 Kaggle worker notebook and OpenAI-compatible image gateway for [OpenManga](https://github.com/pr0h0/OpenManga).

## Contents

* `qwen21_openmanga_kaggle.ipynb` — Kaggle notebook running **Qwen-Image 2.1 Turbo** (`diffusers` `QwenImage21Pipeline` + `unsloth/Qwen-Image-2.1-Turbo-GGUF` `Q4_K_M` + 4-bit `Qwen3-VL-8B-Instruct`) across two independent T4 GPUs with:
  * **Step 1:** Environment check, package installation, and model downloads (~22 GB).
  * **Step 2:** Per-GPU pipeline loading (`WORKERS`) + 512×512 smoke test.
  * **Step 3 (optional):** Gradio UI + Cloudflare tunnel for interactive testing.
  * **Step 4:** FastAPI OpenManga Image API Gateway (`/health`, `/v1/models`, `/v1/images/generations`, `/v1/images/edits` with up to 4 multi-reference images) exposed over a dedicated `trycloudflare.com` tunnel.

## Kaggle Setup

1. Import `qwen21_openmanga_kaggle.ipynb` into Kaggle (**File → Import Notebook → GitHub**).
2. Set **Accelerator: GPU T4 x2** and **Internet: On**.
3. In **Add-ons → Secrets**, create `OPENMANGA_API_TOKEN` with a freshly generated secret token and enable notebook access.
4. Run **Step 1 → Step 2 → Step 4** (and optionally **Step 3**).

## Connecting OpenManga

In OpenManga (**Account → AI providers → OpenAI-compatible (custom URL)**):
* **Base URL:** `https://<printed-subdomain>.trycloudflare.com/v1`
* **API Key:** your `OPENMANGA_API_TOKEN`
* **Image Model:** `qwen-image-2.1-turbo`

## License Notice

This gateway code and notebook wrapper are provided for self-hosted experimentation. Model weights downloaded at runtime (`Qwen/Qwen-Image-2.1-Turbo`, `Qwen/Qwen3-VL-8B-Instruct`) remain subject to their respective upstream licenses (**Qwen Research License — non-commercial** for `Qwen-Image-2.1-Turbo`).
