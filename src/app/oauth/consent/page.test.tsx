import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// cybond-specs#37, design note §2.3, §5, §11. The consent page shows the
// request held in the signed `__Host-` cookie, and only to the user it is bound
// to (identity from auth(), never the request). Every failed check renders the
// same problem view, so nothing reveals which check failed.

const SECRET = 'a-test-secret-that-is-at-least-32-characters'

const { mockAuth, mockSignOut, mockAccountName, mockFindClient, mockRedirect, cookieJar } =
  vi.hoisted(() => ({
    mockAuth: vi.fn(),
    mockSignOut: vi.fn(),
    mockAccountName: vi.fn(),
    mockFindClient: vi.fn(),
    mockRedirect: vi.fn((path: string): never => {
      throw new Error(`NEXT_REDIRECT ${path}`)
    }),
    cookieJar: { get: vi.fn(), set: vi.fn() },
  }))

vi.mock('@/auth', () => ({ auth: mockAuth, signOut: mockSignOut }))
vi.mock('@/env', () => ({
  env: { AUTH_SECRET: 'a-test-secret-that-is-at-least-32-characters' },
}))
vi.mock('next/headers', () => ({ cookies: vi.fn(async () => cookieJar) }))
vi.mock('next/navigation', () => ({ redirect: mockRedirect }))
vi.mock('@/server/oauth/store', () => ({ findClient: mockFindClient }))
vi.mock('@/server/oauth/account-name', () => ({ ownAccountName: mockAccountName }))
vi.mock('@/server/actions/oauth-consent', () => ({ decideAuthorization: vi.fn() }))

import { APP_CLIENT_ID, APP_REDIRECT_URI } from '@/server/oauth/app-client'
import { API_RESOURCE } from '@/server/oauth/config'
import {
  CONSENT_COOKIE,
  consentKey,
  newConsentTicket,
  sealConsent,
} from '@/server/oauth/consent-cookie'
import type { OAuthClient } from '@/server/oauth/store'

import ConsentPage, { metadata } from './page'

const ORIGIN = 'https://cybond.crawfordyoung.dev'
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback'
const PROBLEM_HEADING = "Can't connect this app"

const CLIENT: OAuthClient = {
  id: 'dcr_abc',
  kind: 'dcr',
  clientName: 'Claude',
  redirectUris: [REDIRECT],
  clientUri: null,
  metadataExpiresAt: null,
}

function sealedFor(userId: string, nowSeconds = Math.floor(Date.now() / 1000)): string {
  const ticket = newConsentTicket(
    {
      clientId: CLIENT.id,
      redirectUri: REDIRECT,
      codeChallenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
      scopes: ['cybond.read', 'cybond.write'],
      resource: `${ORIGIN}/api/mcp`,
      state: 'st-123',
    },
    userId,
    nowSeconds,
  )
  return sealConsent(ticket, consentKey(SECRET))
}

function withCookie(value: string | undefined): void {
  cookieJar.get.mockImplementation((name: string) =>
    name === CONSENT_COOKIE && value !== undefined ? { name, value } : undefined,
  )
}

function signedIn(plan: string | null = 'starter'): void {
  mockAuth.mockResolvedValue({ user: { id: 'user-1', plan } })
}

async function renderPage(): Promise<ReturnType<typeof render>> {
  return render(await ConsentPage())
}

function expectProblemView(): void {
  expect(screen.getByRole('heading', { level: 1, name: PROBLEM_HEADING })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /allow/i })).not.toBeInTheDocument()
  expect(screen.getByRole('link', { name: 'Go to Cybond' })).toHaveAttribute('href', '/')
}

describe('ConsentPage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockFindClient.mockResolvedValue(CLIENT)
    mockAccountName.mockResolvedValue('@maya_4821')
    signedIn()
    withCookie(sealedFor('user-1'))
  })

  it('sends a signed-out visitor to /login before reading anything', async () => {
    mockAuth.mockResolvedValue(null)
    await expect(ConsentPage()).rejects.toThrow('NEXT_REDIRECT /login')
    expect(mockRedirect).toHaveBeenCalledWith('/login')
    expect(cookieJar.get).not.toHaveBeenCalled()
  })

  it('asks the bound user to connect the named client, in a main landmark', async () => {
    await renderPage()
    expect(
      screen.getByRole('heading', { level: 1, name: 'Connect Claude to Cybond?' }),
    ).toBeInTheDocument()
    expect(screen.getByRole('main')).toContainElement(screen.getByRole('heading', { level: 1 }))
    expect(screen.getByText('claude.ai')).toBeInTheDocument()
    expect(mockFindClient).toHaveBeenCalledWith(CLIENT.id)
  })

  it('offers the scopes to a member with a plan', async () => {
    await renderPage()
    expect(screen.queryByText(/Connecting apps needs a Cybond plan/)).not.toBeInTheDocument()
    expect(screen.getByRole('checkbox', { name: /Change your calendar/ })).toBeInTheDocument()
  })

  it('tells a member without a plan that connecting needs one', async () => {
    signedIn(null)
    await renderPage()
    expect(screen.getByText(/Connecting apps needs a Cybond plan/)).toBeInTheDocument()
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
  })

  it('lets a member without a plan sign in to the phone app', async () => {
    signedIn(null)
    const ticket = newConsentTicket(
      {
        clientId: APP_CLIENT_ID,
        redirectUri: APP_REDIRECT_URI,
        codeChallenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
        scopes: ['app:use'],
        resource: API_RESOURCE,
        state: 'st-123',
      },
      'user-1',
      Math.floor(Date.now() / 1000),
    )
    withCookie(sealConsent(ticket, consentKey(SECRET)))
    await renderPage()
    expect(
      screen.getByRole('heading', { level: 1, name: 'Sign in to the Cybond phone app?' }),
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Allow' })).toBeEnabled()
    expect(screen.queryByText(/needs a Cybond plan/)).not.toBeInTheDocument()
    expect(mockFindClient).not.toHaveBeenCalled()
  })

  it('shows the problem view when there is no consent cookie', async () => {
    withCookie(undefined)
    await renderPage()
    expectProblemView()
  })

  it('shows the problem view for a cookie bound to another user', async () => {
    withCookie(sealedFor('user-2'))
    await renderPage()
    expectProblemView()
    expect(screen.queryByText(/Claude/)).not.toBeInTheDocument()
  })

  it('shows the problem view for an expired cookie', async () => {
    withCookie(sealedFor('user-1', Math.floor(Date.now() / 1000) - 3600))
    await renderPage()
    expectProblemView()
  })

  it('shows the problem view when the client is no longer registered', async () => {
    mockFindClient.mockResolvedValue(null)
    await renderPage()
    expectProblemView()
  })

  it('names the signed-in account, read by the id auth() gave', async () => {
    await renderPage()
    expect(screen.getByText('@maya_4821')).toBeInTheDocument()
    expect(mockAccountName).toHaveBeenCalledExactlyOnceWith('user-1')
  })

  it('asks nothing of an account it cannot name', async () => {
    mockAccountName.mockResolvedValue(null)
    await renderPage()
    expectProblemView()
  })

  it('"Not you?" ends the session and the request, then comes back to the request', async () => {
    // As Auth.js does once it has signed out.
    mockSignOut.mockImplementation(({ redirectTo }: { readonly redirectTo: string }) =>
      mockRedirect(redirectTo),
    )
    await renderPage()
    expect(mockSignOut).not.toHaveBeenCalled()
    await userEvent.setup().click(screen.getByRole('button', { name: /^Not you\?/ }))

    await waitFor(() => expect(mockSignOut).toHaveBeenCalledOnce())
    const login = new URL(mockSignOut.mock.lastCall![0].redirectTo, ORIGIN)
    expect(login.pathname).toBe('/login')
    expect(login.searchParams.get('account')).toBe('choose')
    const back = new URL(login.searchParams.get('callbackUrl')!, ORIGIN)
    expect(back.pathname).toBe('/oauth/authorize')
    expect(Object.fromEntries(back.searchParams)).toEqual({
      response_type: 'code',
      client_id: CLIENT.id,
      redirect_uri: REDIRECT,
      code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
      code_challenge_method: 'S256',
      scope: 'cybond.read cybond.write',
      resource: `${ORIGIN}/api/mcp`,
      state: 'st-123',
    })
    expect(cookieJar.set).toHaveBeenCalledExactlyOnceWith(CONSENT_COOKIE, '', {
      path: '/',
      httpOnly: true,
      secure: true,
      sameSite: 'lax',
      maxAge: 0,
    })
    expect(cookieJar.set.mock.invocationCallOrder[0]).toBeLessThan(
      mockSignOut.mock.invocationCallOrder[0]!,
    )
  })

  it('has no axe violations on either view', async () => {
    const { container, unmount } = await renderPage()
    expect(await axe(container)).toHaveNoViolations()
    unmount()
    withCookie(undefined)
    const problem = await renderPage()
    expect(await axe(problem.container)).toHaveNoViolations()
  })

  it('keeps the page out of search results', () => {
    expect(metadata.robots).toEqual({ index: false, follow: false })
  })
})
