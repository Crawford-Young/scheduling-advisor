import { createCipheriv, createDecipheriv, randomBytes } from 'crypto'
import { env } from '@/env'
import { decodeTokenKey, TOKEN_KEY_BYTES } from '@/lib/token-key'

export const ENCRYPTION_PREFIX = 'v1:'
const ALGORITHM = 'aes-256-gcm'
const IV_LENGTH_BYTES = 12

function encryptionKey(): Buffer {
  // src/env.ts refuses a wrong-length key at boot; this guards a mocked or
  // skipped env.
  const key = decodeTokenKey(env.TOKEN_ENC_KEY)
  if (key.length !== TOKEN_KEY_BYTES) {
    throw new Error(`TOKEN_ENC_KEY must decode to ${TOKEN_KEY_BYTES} bytes`)
  }
  return key
}

/** The stored ciphertext cannot be read with the current key (rotated key or corrupt row). */
export class TokenDecryptError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TokenDecryptError'
  }
}

export function isEncrypted(value: string): boolean {
  return value.startsWith(ENCRYPTION_PREFIX)
}

export function encryptToken(plain: string): string {
  const iv = randomBytes(IV_LENGTH_BYTES)
  const cipher = createCipheriv(ALGORITHM, encryptionKey(), iv)
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `${ENCRYPTION_PREFIX}${iv.toString('base64')}:${tag.toString('base64')}:${data.toString('base64')}`
}

export function decryptToken(stored: string): string {
  if (!isEncrypted(stored)) return stored
  const parts = stored.split(':')
  const ivB64 = parts[1]
  const tagB64 = parts[2]
  const dataB64 = parts[3]
  if (!ivB64 || !tagB64 || !dataB64) {
    throw new TokenDecryptError('Malformed encrypted token')
  }
  const key = encryptionKey() // a misconfigured key throws a plain Error, never TokenDecryptError
  try {
    const decipher = createDecipheriv(ALGORITHM, key, Buffer.from(ivB64, 'base64'))
    decipher.setAuthTag(Buffer.from(tagB64, 'base64'))
    return Buffer.concat([
      decipher.update(Buffer.from(dataB64, 'base64')),
      decipher.final(),
    ]).toString('utf8')
  } catch {
    throw new TokenDecryptError('Stored token failed authentication')
  }
}
