import { generateKeyPairSync } from 'node:crypto'
import { http, HttpResponse } from 'msw'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { server } from '../../mocks/server'

const { mockAuth, mockLimit, mockReportError, envMock } = vi.hoisted(() => ({
  mockAuth: vi.fn(),
  mockLimit: vi.fn(),
  mockReportError: vi.fn(),
  envMock: {} as Record<string, string | undefined>,
}))

vi.mock('@/auth', () => ({ auth: mockAuth }))
vi.mock('@/env', () => ({ env: envMock }))
// The real rate-limit guard runs; only the Upstash client and the reporting seam are faked.
vi.mock('@/lib/redis', () => ({ ratelimit: { limit: mockLimit } }))
vi.mock('@/lib/report-error', () => ({ reportError: mockReportError }))

const ADMIN = 'owner@example.com'
const GITHUB = 'https://api.github.com'
const REPO = 'acme/feedback'
const INSTALLATION_ID = '42'
const ISSUE_URL = `https://github.com/${REPO}/issues/7`

const { privateKey: PRIVATE_KEY } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
})

const FULL_ENV = {
  FEEDBACK_GITHUB_APP_ID: '1234',
  FEEDBACK_GITHUB_APP_PRIVATE_KEY: PRIVATE_KEY,
  FEEDBACK_GITHUB_INSTALLATION_ID: INSTALLATION_ID,
  FEEDBACK_REPO: REPO,
  FEEDBACK_ADMIN_EMAILS: `someone-else@example.com, ${ADMIN.toUpperCase()}`,
}

const report = {
  title: 'Chip will not move',
  description: 'Dragging does nothing.',
  context: {
    route: '/calendar',
    viewport: { width: 1280, height: 800, devicePixelRatio: 1 },
    userAgent: 'Mozilla/5.0',
    buildSha: null,
    network: [],
    console: [],
  },
}

function setEnv(values: Record<string, string | undefined>): void {
  for (const key of Object.keys(envMock)) delete envMock[key]
  Object.assign(envMock, values)
}

function signedInAs(email: string | null, id = 'user-1', emailVerified = true): void {
  mockAuth.mockResolvedValue({ user: { id, email, emailVerified } })
}

function post(body: string): Request {
  return new Request('http://localhost/api/feedback', {
    method: 'POST',
    body,
    headers: { 'Content-Type': 'application/json' },
  })
}

interface GithubCalls {
  readonly tokenAuth: string[]
  readonly issues: unknown[]
}

function mockGithub(issueStatus = 201): GithubCalls {
  const calls: GithubCalls = { tokenAuth: [], issues: [] }
  server.use(
    http.post(`${GITHUB}/app/installations/${INSTALLATION_ID}/access_tokens`, ({ request }) => {
      calls.tokenAuth.push(request.headers.get('authorization') ?? '')
      return HttpResponse.json({
        token: 'ghs_installation',
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      })
    }),
    http.post(`${GITHUB}/repos/${REPO}/issues`, async ({ request }) => {
      calls.issues.push(await request.json())
      return issueStatus === 201
        ? HttpResponse.json({ html_url: ISSUE_URL, number: 7 }, { status: 201 })
        : HttpResponse.json({ message: 'boom' }, { status: issueStatus })
    }),
  )
  return calls
}

// The handler resolves its config once per module, so each test loads it fresh.
async function load(): Promise<typeof import('@/server/feedback')> {
  vi.resetModules()
  return import('@/server/feedback')
}

beforeEach(() => {
  vi.clearAllMocks()
  setEnv(FULL_ENV)
  signedInAs(ADMIN)
  mockLimit.mockResolvedValue({ success: true })
})

afterEach(() => {
  setEnv({})
})

describe('isFeedbackConfigured', () => {
  it('is true when all five variables are set', async () => {
    const { isFeedbackConfigured } = await load()
    expect(isFeedbackConfigured()).toBe(true)
  })

  it.each(Object.keys(FULL_ENV))('is false without %s', async (name) => {
    setEnv({ ...FULL_ENV, [name]: undefined })
    const { isFeedbackConfigured } = await load()
    expect(isFeedbackConfigured()).toBe(false)
  })

  it('is false when the admin list holds only separators', async () => {
    setEnv({ ...FULL_ENV, FEEDBACK_ADMIN_EMAILS: ' , ' })
    const { isFeedbackConfigured } = await load()
    expect(isFeedbackConfigured()).toBe(false)
  })
})

describe('isFeedbackAdmin', () => {
  it('matches a listed email, trimmed and case-insensitively', async () => {
    const { isFeedbackAdmin } = await load()
    expect(isFeedbackAdmin({ email: ' Owner@Example.com ', emailVerified: true })).toBe(true)
  })

  it.each([
    ['an unlisted email', { email: 'stranger@example.com', emailVerified: true }],
    ['a listed email nobody has verified', { email: ADMIN, emailVerified: false }],
    ['nobody', undefined],
  ])('is false for %s', async (_name, user) => {
    const { isFeedbackAdmin } = await load()
    expect(isFeedbackAdmin(user)).toBe(false)
  })

  it('is false for everyone when the admin list is unset', async () => {
    setEnv({ ...FULL_ENV, FEEDBACK_ADMIN_EMAILS: undefined })
    const { isFeedbackAdmin } = await load()
    expect(isFeedbackAdmin({ email: ADMIN, emailVerified: true })).toBe(false)
  })
})

describe('handleFeedbackRequest', () => {
  it('files the issue for an admin and returns its url and number', async () => {
    const calls = mockGithub()
    const { handleFeedbackRequest } = await load()
    const res = await handleFeedbackRequest(post(JSON.stringify(report)))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ issueUrl: ISSUE_URL, issueNumber: 7 })
    expect(calls.issues).toEqual([
      expect.objectContaining({ title: report.title, labels: ['feedback', 'for:claude-web'] }),
    ])
    // The App JWT rides in a header, never the URL.
    expect(calls.tokenAuth).toEqual([expect.stringMatching(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/)])
  })

  it('rate-limits on the user id under a feedback key, failing closed', async () => {
    mockGithub()
    const { handleFeedbackRequest } = await load()
    await handleFeedbackRequest(post(JSON.stringify(report)))
    expect(mockLimit).toHaveBeenCalledExactlyOnceWith('feedback:user-1')
  })

  it.each([
    ['a signed-out request', null],
    ['a session without a user id', { user: { email: ADMIN, emailVerified: true } }],
    ['an admin address nobody has verified', { user: { id: 'user-1', email: ADMIN } }],
  ])('answers a bare 404 to %s without touching the limiter', async (_name, session) => {
    mockAuth.mockResolvedValue(session)
    const { handleFeedbackRequest } = await load()
    const res = await handleFeedbackRequest(post(JSON.stringify(report)))
    expect(res.status).toBe(404)
    expect(await res.text()).toBe('')
    expect(mockLimit).not.toHaveBeenCalled()
  })

  it('answers a bare 404 to a signed-in non-admin, before reading the body', async () => {
    signedInAs('stranger@example.com')
    const { handleFeedbackRequest } = await load()
    const req = post(JSON.stringify(report))
    const res = await handleFeedbackRequest(req)
    expect(res.status).toBe(404)
    expect(await res.text()).toBe('')
    expect(req.bodyUsed).toBe(false)
    expect(mockLimit).not.toHaveBeenCalled()
  })

  it('answers 404 to everyone when the admin list is unset, even with a GitHub config', async () => {
    setEnv({ ...FULL_ENV, FEEDBACK_ADMIN_EMAILS: undefined })
    const { handleFeedbackRequest } = await load()
    const res = await handleFeedbackRequest(post(JSON.stringify(report)))
    expect(res.status).toBe(404)
    expect(mockLimit).not.toHaveBeenCalled()
  })

  it('answers 429 over the limit and files nothing', async () => {
    const calls = mockGithub()
    mockLimit.mockResolvedValue({ success: false })
    const { handleFeedbackRequest } = await load()
    const res = await handleFeedbackRequest(post(JSON.stringify(report)))
    expect(res.status).toBe(429)
    expect(calls.issues).toEqual([])
  })

  it('answers 503 while the limiter is down and files nothing', async () => {
    const calls = mockGithub()
    mockLimit.mockRejectedValue(new Error('upstash down'))
    const { handleFeedbackRequest } = await load()
    const res = await handleFeedbackRequest(post(JSON.stringify(report)))
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ error: 'Service unavailable, try again' })
    expect(calls.issues).toEqual([])
  })

  it.each([
    ['a body that is not JSON', 'not json'],
    ['a report without a title', JSON.stringify({ ...report, title: ' ' })],
    ['a screenshot that is not a PNG', JSON.stringify({ ...report, screenshot: 'javascript:1' })],
  ])('answers 400 to %s and files nothing', async (_name, body) => {
    const calls = mockGithub()
    const { handleFeedbackRequest } = await load()
    const res = await handleFeedbackRequest(post(body))
    expect(res.status).toBe(400)
    expect(calls.issues).toEqual([])
  })

  it('answers a message-free 500 to an admin when the GitHub config is missing, and reports it', async () => {
    setEnv({ FEEDBACK_ADMIN_EMAILS: ADMIN })
    const { handleFeedbackRequest } = await load()
    const res = await handleFeedbackRequest(post(JSON.stringify(report)))
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: 'internal_error' })
    expect(mockReportError).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ code: 'config_error' }),
    )
  })

  it('answers 502 when GitHub refuses the issue, and reports it', async () => {
    mockGithub(500)
    const { handleFeedbackRequest } = await load()
    const res = await handleFeedbackRequest(post(JSON.stringify(report)))
    expect(res.status).toBe(502)
    expect(mockReportError).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ code: 'github_error' }),
    )
  })
})
