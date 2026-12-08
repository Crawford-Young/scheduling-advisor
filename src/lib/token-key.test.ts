import { describe, expect, it } from 'vitest'
import { decodeTokenKey, TOKEN_KEY_BYTES, tokenEncKeySchema } from './token-key'

const key = (bytes: number): string => Buffer.alloc(bytes, 7).toString('base64')

describe('tokenEncKeySchema (#190)', () => {
  it('accepts a base64 key that decodes to 32 bytes', () => {
    expect(TOKEN_KEY_BYTES).toBe(32)
    expect(tokenEncKeySchema.safeParse(key(32)).success).toBe(true)
  })

  it.each([
    ['empty', ''],
    ['16 bytes', key(16)],
    ['33 bytes', key(33)],
    ['not base64 at all', 'change-me'],
  ])('refuses a key that is %s, naming the variable and the length', (_label, value) => {
    const result = tokenEncKeySchema.safeParse(value)
    expect(result.success).toBe(false)
    expect(result.error?.issues[0]?.message).toBe('TOKEN_ENC_KEY must decode to 32 bytes')
  })
})

describe('decodeTokenKey', () => {
  it('decodes exactly as the encryption does (Node base64)', () => {
    expect(decodeTokenKey(key(32))).toEqual(Buffer.alloc(32, 7))
  })
})
