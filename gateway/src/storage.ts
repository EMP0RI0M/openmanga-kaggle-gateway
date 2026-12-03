import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export class AssetStore {
  constructor(private readonly rootDir: string) {
    mkdirSync(rootDir, { recursive: true });
  }

  put(bytes: Uint8Array, ext: string): { assetId: string; sha256: string } {
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const assetId = `${sha256.slice(0, 24)}.${ext}`;
    const fullPath = this.pathFor(assetId);
    if (!existsSync(fullPath)) {
      writeFileSync(fullPath, bytes);
    }
    return { assetId, sha256 };
  }

  get(assetId: string): Uint8Array | null {
    // Reject path traversal
    if (!/^[a-f0-9]+\.[a-z0-9]+$/i.test(assetId)) return null;
    const fullPath = this.pathFor(assetId);
    if (!existsSync(fullPath)) return null;
    return new Uint8Array(readFileSync(fullPath));
  }

  private pathFor(assetId: string): string {
    return join(this.rootDir, assetId);
  }
}
