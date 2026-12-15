/**
 * Public report token: 128 random bits, base64url (22 chars). Only the sha256
 * hex digest is stored; the plaintext exists in the completion callback only.
 */

import { createHash, randomBytes } from "node:crypto";

export const TOKEN_PATTERN = /^[A-Za-z0-9_-]{22}$/;

export function generateToken(): string {
  return randomBytes(16).toString("base64url");
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}
