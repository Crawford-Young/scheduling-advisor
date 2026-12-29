import { describe, expect, it } from 'vitest'
import {
  EXTENSION_CLIENT,
  EXTENSION_CLIENT_ID,
  EXTENSION_ID,
  EXTENSION_PUBLIC_KEY,
  EXTENSION_REDIRECT_URI,
  extensionIdOf,
} from './extension-client'

// The extension id worked out by hand from the public key, outside this code:
// openssl pkey -pubin -outform DER | openssl dgst -sha256, the first 32 hex
// digits, 0-f written as a-p.
const ID = 'mpddbpppkbajogekgolakhdlnmbkkmjo'
const REDIRECT = `https://${ID}.chromiumapp.org/cybond`

describe('the extension id', () => {
  it("is Chrome's: sha256 of the DER public key, first 16 bytes, a to p", () => {
    expect(extensionIdOf(EXTENSION_PUBLIC_KEY)).toBe(ID)
    expect(EXTENSION_ID).toBe(ID)
    expect(EXTENSION_ID).toMatch(/^[a-p]{32}$/)
  })

  it('comes from an RSA public key in the form a manifest key takes', () => {
    // SubjectPublicKeyInfo of a 2048-bit RSA key: 294 bytes, base64 on one line.
    expect(Buffer.from(EXTENSION_PUBLIC_KEY, 'base64')).toHaveLength(294)
    expect(EXTENSION_PUBLIC_KEY).toMatch(/^[A-Za-z0-9+/]+=*$/)
  })

  it('changes with the key', () => {
    expect(extensionIdOf('AAAA')).not.toBe(ID)
  })
})

describe('the extension client', () => {
  it('has one redirect, on the host Chrome gives the extension', () => {
    expect(EXTENSION_REDIRECT_URI).toBe(REDIRECT)
    expect(EXTENSION_CLIENT.redirectUris).toEqual([REDIRECT])
    expect(EXTENSION_CLIENT.id).toBe(EXTENSION_CLIENT_ID)
  })

  it('has an id no registration can be given', () => {
    expect(EXTENSION_CLIENT_ID).not.toMatch(/^(?:dcr_|https:)/)
  })
})
