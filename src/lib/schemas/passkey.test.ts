import { describe, expect, it } from 'vitest'
import { passkeyAnswerSchema, passkeyRegistrationSchema } from './passkey'

const credential = { id: 'YWJj', rawId: 'YWJj', type: 'public-key', clientExtensionResults: {} }
const answer = { clientDataJSON: 'YQ', authenticatorData: 'Yg', signature: 'Yw' }
const made = { clientDataJSON: 'YQ', attestationObject: 'Yg' }

describe('what a browser answers a passkey request with', () => {
  it('drops what nothing reads', () => {
    expect(
      passkeyAnswerSchema.parse({
        ...credential,
        authenticatorAttachment: 'platform',
        clientExtensionResults: { credProps: { rk: true } },
        response: { ...answer, userHandle: null, more: 1 },
      }),
    ).toEqual({ ...credential, authenticatorAttachment: 'platform', response: answer })
  })

  it('keeps a passkey whose way of connecting is new to us', () => {
    const parse = (transports: unknown) =>
      passkeyRegistrationSchema.parse({ ...credential, response: { ...made, transports } }).response
        .transports
    expect(parse(['internal', 'hybrid'])).toEqual(['internal', 'hybrid'])
    expect(parse(['telepathy'])).toBeUndefined()
  })

  it.each([
    ['no credential', null],
    ['another type', { ...credential, type: 'password', response: answer }],
    ['text that is not base64url', { ...credential, id: 'a b', response: answer }],
    [
      'an answer too large',
      { ...credential, response: { ...answer, signature: 'a'.repeat(20_001) } },
    ],
  ])('refuses %s', (_, value) => {
    expect(passkeyAnswerSchema.safeParse(value).success).toBe(false)
  })
})
