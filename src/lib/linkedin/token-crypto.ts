import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const TOKEN_CIPHER_VERSION = "v1";
const AES_KEY_BYTES = 32;
const AES_IV_BYTES = 12;

export function parseLinkedInEncryptionKey(raw = process.env.LINKEDIN_TOKEN_ENCRYPTION_KEY): Buffer {
  if (!raw?.trim()) {
    throw new Error("LINKEDIN_TOKEN_ENCRYPTION_KEY is not configured.");
  }

  const key = Buffer.from(raw.trim(), "base64");
  if (key.length !== AES_KEY_BYTES) {
    throw new Error("LINKEDIN_TOKEN_ENCRYPTION_KEY must be a base64-encoded 32-byte key.");
  }
  return key;
}

export function encryptLinkedInToken(plaintext: string, rawKey?: string): string {
  if (!plaintext) throw new Error("Cannot encrypt an empty LinkedIn token.");
  const key = parseLinkedInEncryptionKey(rawKey);
  const iv = randomBytes(AES_IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [TOKEN_CIPHER_VERSION, iv.toString("base64url"), tag.toString("base64url"), ciphertext.toString("base64url")].join(".");
}

export function decryptLinkedInToken(envelope: string, rawKey?: string): string {
  const [version, ivValue, tagValue, ciphertextValue, extra] = envelope.split(".");
  if (version !== TOKEN_CIPHER_VERSION || !ivValue || !tagValue || ciphertextValue === undefined || extra !== undefined) {
    throw new Error("Stored LinkedIn token has an unsupported encrypted format.");
  }

  const key = parseLinkedInEncryptionKey(rawKey);
  const iv = Buffer.from(ivValue, "base64url");
  const tag = Buffer.from(tagValue, "base64url");
  const ciphertext = Buffer.from(ciphertextValue, "base64url");
  if (iv.length !== AES_IV_BYTES || tag.length !== 16) {
    throw new Error("Stored LinkedIn token has invalid encryption metadata.");
  }

  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}
