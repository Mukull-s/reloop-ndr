import crypto from "node:crypto";

interface VaultEntry {
  encryptedKey: string;
  tenantId: string;
  expiresAtMs: number;
}

export interface EvalApiKeyVaultOptions {
  encryptionKeyHex?: string;
  ttlMs?: number;
  maxEntries?: number;
  now?: () => number;
}

const DEFAULT_TTL_MS = 2 * 60 * 60_000;
const DEFAULT_MAX_ENTRIES = 10_000;

/**
 * Ephemeral, in-memory AES-256-GCM vault holding evaluation TMS API keys keyed
 * by conversation ID so `POST /api/eval/conversations/:id/messages` can execute
 * TMS checks and write-backs without storing plaintext keys in PostgreSQL or logs.
 */
export class EvalApiKeyVault {
  private readonly key: Buffer;
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, VaultEntry>();

  constructor(options: EvalApiKeyVaultOptions = {}) {
    this.key =
      options.encryptionKeyHex && /^[0-9a-fA-F]{64}$/.test(options.encryptionKeyHex)
        ? Buffer.from(options.encryptionKeyHex, "hex")
        : crypto.randomBytes(32);
    this.ttlMs = Math.max(1_000, options.ttlMs ?? DEFAULT_TTL_MS);
    this.maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_MAX_ENTRIES);
    this.now = options.now ?? (() => Date.now());
  }

  public set(conversationId: string, tenantId: string, apiKey: string): void {
    const trimmed = apiKey.trim();
    if (!trimmed) {
      throw new Error("Cannot store empty TMS API key in eval vault");
    }

    const currentMs = this.now();
    this.evictExpired(currentMs);
    if (this.entries.size >= this.maxEntries && !this.entries.has(conversationId)) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
      }
    }

    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", this.key, iv);
    const ciphertext = Buffer.concat([
      cipher.update(trimmed, "utf8"),
      cipher.final(),
    ]);
    const tag = cipher.getAuthTag();
    const encryptedKey = `v1:${iv.toString("base64url")}:${tag.toString("base64url")}:${ciphertext.toString("base64url")}`;

    this.entries.set(conversationId, {
      encryptedKey,
      tenantId,
      expiresAtMs: currentMs + this.ttlMs,
    });
  }

  public get(
    conversationId: string
  ): { apiKey: string; tenantId: string } | null {
    const entry = this.entries.get(conversationId);
    if (!entry) {
      return null;
    }
    if (entry.expiresAtMs <= this.now()) {
      this.entries.delete(conversationId);
      return null;
    }

    const parts = entry.encryptedKey.split(":");
    if (parts.length !== 4 || parts[0] !== "v1") {
      this.entries.delete(conversationId);
      return null;
    }
    const iv = Buffer.from(parts[1] ?? "", "base64url");
    const tag = Buffer.from(parts[2] ?? "", "base64url");
    const ciphertext = Buffer.from(parts[3] ?? "", "base64url");

    try {
      const decipher = crypto.createDecipheriv("aes-256-gcm", this.key, iv);
      decipher.setAuthTag(tag);
      const plaintext = Buffer.concat([
        decipher.update(ciphertext),
        decipher.final(),
      ]).toString("utf8");
      return { apiKey: plaintext, tenantId: entry.tenantId };
    } catch {
      this.entries.delete(conversationId);
      return null;
    }
  }

  public delete(conversationId: string): void {
    this.entries.delete(conversationId);
  }

  public size(): number {
    this.evictExpired(this.now());
    return this.entries.size;
  }

  private evictExpired(currentMs: number): void {
    for (const [id, entry] of this.entries.entries()) {
      if (entry.expiresAtMs <= currentMs) {
        this.entries.delete(id);
      }
    }
  }
}
