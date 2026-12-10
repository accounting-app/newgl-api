import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/** AES-256-GCM for secrets kept in the database (bank access tokens). One string: iv.tag.ciphertext, each base64. */
function key(masterKeyBase64: string | undefined): Buffer {
  const bytes = Buffer.from(masterKeyBase64 ?? "", "base64");
  if (bytes.length !== 32) throw new Error("BANK_TOKEN_ENCRYPTION_KEY must be 32 bytes, base64 encoded");
  return bytes;
}

export function sealSecret(plaintext: string, masterKeyBase64: string | undefined): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(masterKeyBase64), iv);
  const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), body].map((part) => part.toString("base64")).join(".");
}

export function openSecret(sealed: string, masterKeyBase64: string | undefined): string {
  const [iv, tag, body] = sealed.split(".").map((part) => Buffer.from(part, "base64"));
  if (!iv || !tag || !body) throw new Error("Malformed sealed secret");
  const decipher = createDecipheriv("aes-256-gcm", key(masterKeyBase64), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
}
