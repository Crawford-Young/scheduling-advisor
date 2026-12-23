import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto'
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server'
import { isoCBOR } from '@simplewebauthn/server/helpers'

// A passkey made of code (WebAuthn §6): real keys and real signatures over the
// bytes a device would sign, so the server checks the real thing. Its knobs
// are the ways an answer can be wrong.

const FLAGS = { present: 0x01, verified: 0x04, attested: 0x40 } as const
const COUNTER_BYTES = 4
const AAGUID_BYTES = 16
const ID_BYTES = 32
// COSE (RFC 9053): an EC2 key, ES256, on P-256.
const COSE = { kty: 1, alg: 3, crv: -1, x: -2, y: -3 } as const

export interface AnswerOptions {
  readonly origin?: string
  readonly rpId?: string
  /** Whether the device checked a face, finger or PIN. */
  readonly verified?: boolean
}

const sha256 = (value: string | Buffer): Buffer => createHash('sha256').update(value).digest()
const base64url = (value: Uint8Array | string): string => Buffer.from(value).toString('base64url')

export class SoftwarePasskey {
  readonly id = base64url(randomBytes(ID_BYTES))
  counter = 0
  /** The user id it was made for; a passkey names its owner in every answer. */
  owner = 'ada'
  private readonly privateKey: KeyObject
  private readonly cosePublicKey: Uint8Array

  constructor(
    private readonly site: { readonly origin: string; readonly rpId: string },
    /** False for a device that keeps no use count, as most phones do. */
    private readonly counts = true,
  ) {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    this.privateKey = privateKey
    const { x = '', y = '' } = publicKey.export({ format: 'jwk' })
    this.cosePublicKey = isoCBOR.encode(
      new Map<number, number | Uint8Array>([
        [COSE.kty, 2],
        [COSE.alg, -7],
        [COSE.crv, 1],
        [COSE.x, new Uint8Array(Buffer.from(x, 'base64url'))],
        [COSE.y, new Uint8Array(Buffer.from(y, 'base64url'))],
      ]),
    )
  }

  register(challenge: string, options: AnswerOptions = {}): RegistrationResponseJSON {
    const id = Buffer.from(this.id, 'base64url')
    const idLength = Buffer.alloc(2)
    idLength.writeUInt16BE(id.length)
    const authData = Buffer.concat([
      this.authenticatorData(options, FLAGS.attested),
      Buffer.alloc(AAGUID_BYTES),
      idLength,
      id,
      this.cosePublicKey,
    ])
    const attestation = new Map<string, unknown>([
      ['fmt', 'none'],
      ['attStmt', new Map()],
      ['authData', new Uint8Array(authData)],
    ])
    return {
      ...this.credential(),
      response: {
        clientDataJSON: base64url(this.clientData('webauthn.create', challenge, options)),
        attestationObject: base64url(isoCBOR.encode(attestation as never)),
        transports: ['internal'],
      },
    }
  }

  answer(challenge: string, options: AnswerOptions = {}): AuthenticationResponseJSON {
    if (this.counts) this.counter += 1
    const clientData = this.clientData('webauthn.get', challenge, options)
    const authData = this.authenticatorData(options, 0)
    const signature = sign('sha256', Buffer.concat([authData, sha256(clientData)]), this.privateKey)
    return {
      ...this.credential(),
      response: {
        clientDataJSON: base64url(clientData),
        authenticatorData: base64url(authData),
        signature: base64url(signature),
        userHandle: base64url(Buffer.from(this.owner)),
      },
    }
  }

  private credential() {
    return { id: this.id, rawId: this.id, type: 'public-key', clientExtensionResults: {} } as const
  }

  private clientData(type: string, challenge: string, options: AnswerOptions): string {
    const origin = options.origin ?? this.site.origin
    return JSON.stringify({ type, challenge, origin, crossOrigin: false })
  }

  private authenticatorData(options: AnswerOptions, extra: number): Buffer {
    const { rpId = this.site.rpId, verified = true } = options
    const count = Buffer.alloc(COUNTER_BYTES)
    count.writeUInt32BE(this.counter)
    const flags = FLAGS.present | (verified ? FLAGS.verified : 0) | extra
    return Buffer.concat([sha256(rpId), Buffer.from([flags]), count])
  }
}
