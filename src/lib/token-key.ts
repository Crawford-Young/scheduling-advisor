import { z } from 'zod'

// The OAuth-token encryption key (TOKEN_ENC_KEY): 32 random bytes, base64.
// One decoder for both the boot and build check in src/env.ts and the encryption in
// src/lib/token-crypto.ts, so a key that boots is a key that encrypts (#190).

export const TOKEN_KEY_BYTES = 32

const WRONG_LENGTH = `TOKEN_ENC_KEY must decode to ${TOKEN_KEY_BYTES} bytes`

/** The key's bytes, decoded as Node's base64 decoder reads them. */
export function decodeTokenKey(value: string): Buffer {
  return Buffer.from(value, 'base64')
}

/** Refuses at boot (and in `next build`) a key that would fail at the first token read or write. */
export const tokenEncKeySchema = z
  .string()
  .refine((value) => decodeTokenKey(value).length === TOKEN_KEY_BYTES, { message: WRONG_LENGTH })
