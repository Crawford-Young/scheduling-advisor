import { createOAuthClient, REVOKE_URL, TOKEN_URL } from './oauth'
import { createFakeTokenServer, sha256 } from './testing'

const VERIFIER = 'v'.repeat(43)

/** The other tests are worth what this server is strict about. */
describe('the fake token server', () => {
  function setup() {
    const server = createFakeTokenServer()
    return { server, oauth: createOAuthClient({ fetch: server.fetch }) }
  }

  it('ends the sign-in when a code comes twice', async () => {
    const { server, oauth } = setup()
    const code = server.issueCode(sha256(VERIFIER, 'base64url'))
    expect(await oauth.exchangeCode({ code, verifier: VERIFIER })).toMatchObject({ ok: true })
    expect(server.liveSignIns()).toBe(1)
    expect(await oauth.exchangeCode({ code, verifier: VERIFIER })).toMatchObject({ ok: false })
    expect(server.liveSignIns()).toBe(0)
  })

  it('refuses a code without its verifier, and a code it never gave', async () => {
    const { server, oauth } = setup()
    const code = server.issueCode(sha256(VERIFIER, 'base64url'))
    const refused = { ok: false, error: { kind: 'invalid_grant' } }
    expect(await oauth.exchangeCode({ code, verifier: 'w'.repeat(43) })).toEqual(refused)
    expect(await oauth.exchangeCode({ code: 'other', verifier: VERIFIER })).toEqual(refused)
    expect(server.liveSignIns()).toBe(0)
  })

  it('ends the sign-in when a refresh token comes twice', async () => {
    const { server, oauth } = setup()
    const { refreshToken } = server.signIn()
    expect(await oauth.refresh(refreshToken)).toMatchObject({ ok: true })
    expect(await oauth.refresh(refreshToken)).toMatchObject({ ok: false })
    expect(server.liveSignIns()).toBe(0)
  })

  it('takes only a POST to its own addresses, as a form without repeats', async () => {
    const { server } = setup()
    const { signal } = new AbortController()
    const headers = { 'Content-Type': 'application/x-www-form-urlencoded' }
    const redirect = 'error'
    await expect(
      server.fetch(TOKEN_URL, { method: 'GET', headers, signal, redirect }),
    ).rejects.toThrow()
    await expect(
      server.fetch(`${REVOKE_URL}?token=x`, { method: 'POST', headers, signal, redirect }),
    ).rejects.toThrow()
    const repeated = { method: 'POST', headers, body: 'token=a&token=b', signal, redirect } as const
    expect((await server.fetch(REVOKE_URL, repeated)).status).toBe(400)
    const json = { ...repeated, headers: {}, body: 'token=a' }
    expect((await server.fetch(REVOKE_URL, json)).status).toBe(400)
    const nameless = { ...repeated, body: 'token=a' }
    expect((await server.fetch(REVOKE_URL, nameless)).status).toBe(400)
  })
})
