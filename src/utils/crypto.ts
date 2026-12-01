import crypto from "node:crypto";
import bcrypt from "bcrypt";

function deriveAesKey(rawKey: string): Buffer {
  if (!rawKey || typeof rawKey !== "string") {
    throw new Error("Encryption key is required");
  }
  const trimmed = rawKey.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, "hex");
  }
  return crypto.createHash("sha256").update(trimmed, "utf8").digest();
}

export function encryptSecret(payload: unknown, rawKey: string): string {
  const key = deriveAesKey(rawKey);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const plaintext =
    typeof payload === "string" ? payload : JSON.stringify(payload);
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return JSON.stringify({
    v: 1,
    alg: "aes-256-gcm",
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    data: ciphertext.toString("base64"),
  });
}

export function decryptSecret<T = Record<string, unknown>>(
  serialized: string,
  rawKey: string,
): T {
  const key = deriveAesKey(rawKey);
  const envelope = JSON.parse(serialized) as {
    alg?: string;
    iv: string;
    tag: string;
    data: string;
  };
  if (!envelope || envelope.alg !== "aes-256-gcm") {
    throw new Error("Unsupported encrypted credential format");
  }
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    key,
    Buffer.from(envelope.iv, "base64"),
  );
  decipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(envelope.data, "base64")),
    decipher.final(),
  ]).toString("utf8");
  return JSON.parse(decrypted) as T;
}

export async function hashPassword(plain: string): Promise<string> {
  return bcrypt.hash(plain, 12);
}

export async function verifyPassword(
  candidate: string,
  hashOrPlain: { hash?: string; plain?: string },
): Promise<boolean> {
  if (hashOrPlain.hash) {
    return bcrypt.compare(candidate, hashOrPlain.hash);
  }
  if (hashOrPlain.plain) {
    const a = crypto.createHash("sha256").update(candidate).digest();
    const b = crypto.createHash("sha256").update(hashOrPlain.plain).digest();
    return crypto.timingSafeEqual(a, b);
  }
  return false;
}
