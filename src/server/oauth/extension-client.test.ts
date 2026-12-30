import { describe, expect, it } from 'vitest'
import { BLOCKER_RESOURCE, MCP_RESOURCE, OAUTH_SCOPES } from './config'
import {
  EXTENSION_CLIENT,
  EXTENSION_CLIENT_ID,
  EXTENSION_ID,
  EXTENSION_PUBLIC_KEY,
  EXTENSION_REDIRECT_URI,
  extensionIdOf,
  firstPartyClient,
  isClientRedirect,
  isReservedRedirect,
  namesResourceOf,
  resourceOf,
  scopesAskedBy,
} from './extension-client'
import type { OAuthClient } from './store'

// The extension id worked out by hand from the public key, outside this code:
// openssl pkey -pubin -outform DER | openssl dgst -sha256, the first 32 hex
// digits, 0-f written as a-p.
const ID = 'mpddbpppkbajogekgolakhdlnmbkkmjo'
const REDIRECT = `https://${ID}.chromiumapp.org/cybond`

const OTHER: OAuthClient = {
  id: 'dcr_other',
  kind: 'dcr',
  clientName: 'Other',
  redirectUris: ['https://app.example/cb', REDIRECT],
  clientUri: null,
  metadataExpiresAt: null,
}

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

  it('is the only first-party client', () => {
    expect(firstPartyClient(EXTENSION_CLIENT_ID)).toBe(EXTENSION_CLIENT)
    expect(firstPartyClient('dcr_other')).toBeNull()
    expect(firstPartyClient(EXTENSION_CLIENT_ID.toUpperCase())).toBeNull()
  })
})

describe('isReservedRedirect', () => {
  it.each([
    REDIRECT,
    `https://${ID}.chromiumapp.org/`,
    `https://${ID}.chromiumapp.org/other?x=1`,
    `https://${ID.toUpperCase()}.CHROMIUMAPP.ORG/cybond`,
    `https://${ID}.chromiumapp.org./cybond`,
    `https://${ID}.chromiumapp.org:8443/cybond`,
  ])('keeps %s for the extension', (uri) => {
    expect(isReservedRedirect(uri)).toBe(true)
  })

  it.each([
    'https://app.example/cb',
    'https://aaaabbbbccccddddeeeeffffgggghhhh.chromiumapp.org/cb',
    `https://app.example/${ID}.chromiumapp.org`,
    'not a url',
  ])('leaves %s alone', (uri) => {
    expect(isReservedRedirect(uri)).toBe(false)
  })
})

describe('isClientRedirect', () => {
  it('takes the exact redirect of the extension from the extension only', () => {
    expect(isClientRedirect(EXTENSION_CLIENT, REDIRECT)).toBe(true)
    expect(isClientRedirect(OTHER, REDIRECT)).toBe(false)
  })

  it.each([`${REDIRECT}/`, `${REDIRECT}?a=1`, `https://${ID}.chromiumapp.org/`])(
    'refuses the near miss %s',
    (uri) => {
      expect(isClientRedirect(EXTENSION_CLIENT, uri)).toBe(false)
    },
  )

  it('takes any other registered redirect as before', () => {
    expect(isClientRedirect(OTHER, 'https://app.example/cb')).toBe(true)
    expect(isClientRedirect(OTHER, 'https://app.example/cb2')).toBe(false)
  })
})

describe('scopesAskedBy', () => {
  it('gives the extension its one scope, asked for by name', () => {
    expect(scopesAskedBy(EXTENSION_CLIENT_ID, 'blocker:read')).toEqual(['blocker:read'])
    expect(scopesAskedBy(EXTENSION_CLIENT_ID, ' blocker:read ')).toEqual(['blocker:read'])
  })

  it.each([
    null,
    '',
    'cybond.read',
    'blocker:read cybond.read',
    'cybond.read blocker:read',
    'BLOCKER:READ',
  ])('refuses the extension %j', (scope) => {
    expect(scopesAskedBy(EXTENSION_CLIENT_ID, scope)).toBeNull()
  })

  it.each(['blocker:read', 'blocker:read cybond.read', 'cybond.write blocker:read'])(
    'refuses any other client %j',
    (scope) => {
      expect(scopesAskedBy('dcr_other', scope)).toBeNull()
    },
  )

  it('leaves every other client the calendar scopes, all of them when none is sent', () => {
    expect(scopesAskedBy('dcr_other', null)).toEqual([...OAUTH_SCOPES])
    expect(scopesAskedBy('dcr_other', 'cybond.write')).toEqual(['cybond.read', 'cybond.write'])
  })
})

describe('the resource a client is given tokens for', () => {
  it('is the site blocking endpoint for the extension and /api/mcp for the rest', () => {
    expect(resourceOf(EXTENSION_CLIENT_ID)).toBe(BLOCKER_RESOURCE)
    expect(resourceOf('dcr_other')).toBe(MCP_RESOURCE)
  })

  it('is the only one it may name', () => {
    expect(namesResourceOf(EXTENSION_CLIENT_ID, BLOCKER_RESOURCE)).toBe(true)
    expect(namesResourceOf(EXTENSION_CLIENT_ID, MCP_RESOURCE)).toBe(false)
    expect(namesResourceOf('dcr_other', MCP_RESOURCE)).toBe(true)
    expect(namesResourceOf('dcr_other', BLOCKER_RESOURCE)).toBe(false)
    expect(namesResourceOf('dcr_other', 'not a url')).toBe(false)
  })
})
