import crypto from "node:crypto";

const DEFAULT_DEV_HMAC_KEY = "reloop-dev-hmac-fallback-key";

/**
 * Normalizes Indian mobile numbers to `+91XXXXXXXXXX` for deterministic HMAC matching.
 * Returns null when phone is missing or contains fewer than 8 digits (never invents data).
 */
export function normalizePhoneForHmac(phone: string | null | undefined): string | null {
  if (!phone) {
    return null;
  }
  const trimmed = phone.trim();
  if (!trimmed) {
    return null;
  }
  const digits = trimmed.replace(/\D/g, "");
  if (digits.length < 8) {
    return null;
  }
  if (digits.length === 10 && /^[6-9]\d{9}$/.test(digits)) {
    return `+91${digits}`;
  }
  if (digits.length === 11 && /^0[6-9]\d{9}$/.test(digits)) {
    return `+91${digits.slice(1)}`;
  }
  if (digits.length === 12 && /^91[6-9]\d{9}$/.test(digits)) {
    return `+${digits}`;
  }
  return digits;
}

/**
 * Computes a deterministic keyed HMAC-SHA256 hex digest.
 * Never logs or returns raw secrets.
 */
export function computeKeyedHmac(value: string, hmacKeyHex?: string): string {
  const key = hmacKeyHex && /^[0-9a-fA-F]{64}$/.test(hmacKeyHex)
    ? Buffer.from(hmacKeyHex, "hex")
    : Buffer.from(hmacKeyHex || DEFAULT_DEV_HMAC_KEY, "utf8");
  return crypto.createHmac("sha256", key).update(value, "utf8").digest("hex");
}

/**
 * Encrypts sensitive customer PII using AES-256-GCM when a 32-byte hex key is configured.
 * Returns null if value is empty or no encryption key is configured.
 */
export function encryptPiiIfConfigured(
  plaintext: string | null | undefined,
  encryptionKeyHex?: string
): string | null {
  if (!plaintext || !plaintext.trim()) {
    return null;
  }
  if (!encryptionKeyHex || !/^[0-9a-fA-F]{64}$/.test(encryptionKeyHex)) {
    return null;
  }
  const key = Buffer.from(encryptionKeyHex, "hex");
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString("base64url")}:${tag.toString("base64url")}:${encrypted.toString("base64url")}`;
}
