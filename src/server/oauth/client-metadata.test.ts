// @vitest-environment node
import { describe, expect, it } from 'vitest'
import {
  MAX_CLIENT_NAME_LENGTH,
  MAX_REDIRECT_URIS,
  checkedClientMetadata,
  sanitizeClientName,
} from './client-metadata'
import { APP_REDIRECT_URI } from './app-client'
import { EXTENSION_REDIRECT_URI } from './extension-client'

// Design §2.2: what a DCR request or a CIMD document may register. The name
// is shown on the consent screen, so it is cleaned (§11 "Phishing client
// names"); the redirect URIs are the only places a code is ever sent (§11
// "Open redirect").

const APP = 'https://app.example/callback'

describe('sanitizeClientName (phishing client names, §11)', () => {
  it.each([
    ['Claude', 'Claude'],
    ['  Claude  ', 'Claude'],
    ['Claude\u0000\u0007Desktop', 'ClaudeDesktop'],
    ['Claude\nDesktop\tApp', 'Claude Desktop App'],
    // A right-to-left override would make "Evil\u202emoc.elgoog" render as "Evilgoogle.com".
    ['Evil\u202emoc.elgoog', 'Evilmoc.elgoog'],
    ['a\u2066b\u2069c\u200fd\u200be\ufefff', 'abcdef'],
    ['a\u0085b\u2028c', 'a b c'],
    ['many    spaces', 'many spaces'],
  ])('%j → %j', (raw, clean) => {
    expect(sanitizeClientName(raw)).toBe(clean)
  })
})

describe('checkedClientMetadata', () => {
  it('keeps a clean name, the URIs and an https client_uri', () => {
    expect(
      checkedClientMetadata({
        client_name: ' My\u202e App ',
        redirect_uris: [APP],
        client_uri: 'https://app.example/',
      }),
    ).toEqual({
      ok: true,
      metadata: {
        clientName: 'My App',
        redirectUris: [APP],
        clientUri: 'https://app.example/',
      },
    })
  })

  it('names a nameless client after its first redirect host', () => {
    expect(checkedClientMetadata({ redirect_uris: ['http://127.0.0.1:3333/cb'] })).toEqual({
      ok: true,
      metadata: {
        clientName: '127.0.0.1:3333',
        redirectUris: ['http://127.0.0.1:3333/cb'],
        clientUri: null,
      },
    })
    expect(
      checkedClientMetadata({ client_name: '\u202e\u0000 ', redirect_uris: [APP] }),
    ).toMatchObject({ ok: true, metadata: { clientName: 'app.example' } })
  })

  it(`cuts the fallback redirect-host name to ${MAX_CLIENT_NAME_LENGTH} characters`, () => {
    const host = `${'h'.repeat(60)}.${'k'.repeat(60)}.example`
    const result = checkedClientMetadata({ redirect_uris: [`https://${host}/cb`] })
    expect(result).toMatchObject({
      ok: true,
      metadata: { clientName: host.slice(0, MAX_CLIENT_NAME_LENGTH) },
    })
  })

  it(`accepts a name of ${MAX_CLIENT_NAME_LENGTH} characters after cleaning, refuses one longer`, () => {
    const name = 'n'.repeat(MAX_CLIENT_NAME_LENGTH)
    expect(checkedClientMetadata({ client_name: `${name}\u202e`, redirect_uris: [APP] }).ok).toBe(
      true,
    )
    expect(checkedClientMetadata({ client_name: `${name}n`, redirect_uris: [APP] })).toEqual({
      ok: false,
      error: 'invalid_client_metadata',
    })
  })

  it.each([
    'http://app.example/',
    'javascript:alert(1)',
    'ftp://app.example/',
    'https://user@app.example/',
    'not a url',
    `https://app.example/${'a'.repeat(2048)}`,
  ])('refuses the client_uri %j', (clientUri) => {
    expect(checkedClientMetadata({ redirect_uris: [APP], client_uri: clientUri })).toEqual({
      ok: false,
      error: 'invalid_client_metadata',
    })
  })

  // §11 "Open redirect": table of accepted and refused redirect URIs.
  it.each([
    [APP, true],
    ['https://app.example/cb?x=1', true],
    ['http://127.0.0.1:8080/cb', true],
    ['http://[::1]/cb', true],
    ['http://localhost:9/cb', true],
    ['http://app.example/cb', false],
    ['https://app.example/cb#frag', false],
    ['https://user:pw@app.example/cb', false],
    ['javascript:alert(1)', false],
    ['data:text/html,hi', false],
    ['com.example.app:/cb', false],
    [`https://app.example/${'a'.repeat(2048)}`, false],
  ])('redirect URI %j → accepted %s', (uri, accepted) => {
    const result = checkedClientMetadata({ redirect_uris: [uri] })
    expect(result.ok).toBe(accepted)
    if (!accepted) expect(result).toEqual({ ok: false, error: 'invalid_redirect_uri' })
  })

  it(`refuses no redirect URI, and more than ${MAX_REDIRECT_URIS}`, () => {
    expect(checkedClientMetadata({ redirect_uris: [] })).toEqual({
      ok: false,
      error: 'invalid_redirect_uri',
    })
    const six = Array.from({ length: MAX_REDIRECT_URIS + 1 }, (_, i) => `${APP}${i}`)
    expect(checkedClientMetadata({ redirect_uris: six })).toEqual({
      ok: false,
      error: 'invalid_redirect_uri',
    })
    expect(checkedClientMetadata({ redirect_uris: six.slice(1) }).ok).toBe(true)
  })

  it('refuses the whole registration when any one URI is refused', () => {
    expect(checkedClientMetadata({ redirect_uris: [APP, 'http://evil.example/'] })).toEqual({
      ok: false,
      error: 'invalid_redirect_uri',
    })
  })
})

describe("the ground of Cybond's own clients (#841)", () => {
  const { host } = new URL(EXTENSION_REDIRECT_URI)

  it.each([
    [EXTENSION_REDIRECT_URI],
    [`https://${host}/`],
    [`https://${host.toUpperCase()}/cybond`],
    [`https://${host}./cybond`],
    [`https://${host}:444/cybond`],
    [APP_REDIRECT_URI],
    ['dev.crawfordyoung.cybond://oauth/callback'],
  ])('is no other client’s to register: %s', (uri) => {
    expect(checkedClientMetadata({ redirect_uris: [APP, uri] })).toEqual({
      ok: false,
      error: 'invalid_redirect_uri',
    })
  })

  it('leaves other extensions as they were', () => {
    const uri = `https://${'a'.repeat(32)}.chromiumapp.org/cb`
    expect(checkedClientMetadata({ redirect_uris: [uri] }).ok).toBe(true)
  })
})
