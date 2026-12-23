// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const env = vi.hoisted((): { RESEND_API_KEY?: string; EMAIL_FROM?: string } => ({}))
vi.mock('@/env', () => ({ env }))
const error = vi.hoisted(() => vi.fn())
vi.mock('@/lib/logger', () => ({ logger: { error } }))

import { emailIsOn, sendEmail } from './send'

const EMAIL = {
  to: 'ada@example.test',
  subject: 'Your code',
  text: 'The code is 123456.',
  idempotencyKey: 'code/1',
}
const send = vi.fn<typeof fetch>()
const answer = (status: number): Response => new Response('{}', { status })

beforeEach(() => {
  env.RESEND_API_KEY = 're_test'
  env.EMAIL_FROM = 'Cybond <hello@example.test>'
  vi.stubGlobal('fetch', send)
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.resetAllMocks()
})

describe('sendEmail', () => {
  it('hands the email to the provider, with the key in a header and nothing in the address', async () => {
    send.mockResolvedValue(answer(200))
    expect(await sendEmail(EMAIL)).toBe(true)
    expect(send).toHaveBeenCalledTimes(1)
    const [url, init] = send.mock.calls[0]!
    expect(url).toBe('https://api.resend.com/emails')
    expect(init?.headers).toEqual({
      Authorization: 'Bearer re_test',
      'Content-Type': 'application/json',
      'Idempotency-Key': 'code/1',
    })
    expect(JSON.parse(String(init?.body))).toEqual({
      from: 'Cybond <hello@example.test>',
      to: ['ada@example.test'],
      subject: 'Your code',
      text: 'The code is 123456.',
    })
  })

  it.each([500, 503, 429])('tries once more, under the same key, after a %i', async (status) => {
    send.mockResolvedValueOnce(answer(status)).mockResolvedValueOnce(answer(200))
    expect(await sendEmail(EMAIL)).toBe(true)
    const keys = send.mock.calls.map(([, init]) =>
      new Headers(init?.headers).get('idempotency-key'),
    )
    expect(keys).toEqual(['code/1', 'code/1'])
  })

  it('tries once more after no answer, then gives up', async () => {
    send.mockRejectedValue(new Error(`could not send ${EMAIL.text} to ${EMAIL.to}`))
    expect(await sendEmail(EMAIL)).toBe(false)
    expect(send).toHaveBeenCalledTimes(2)
  })

  it.each([400, 401, 403, 409, 422])(
    'takes a %i as a no, and does not ask again',
    async (status) => {
      send.mockResolvedValue(answer(status))
      expect(await sendEmail(EMAIL)).toBe(false)
      expect(send).toHaveBeenCalledTimes(1)
    },
  )

  it('logs neither the address nor the text', async () => {
    send.mockRejectedValueOnce(new Error(`could not send ${EMAIL.text} to ${EMAIL.to}`))
    send.mockResolvedValueOnce(answer(422))
    await sendEmail(EMAIL)
    expect(error).toHaveBeenCalledTimes(2)
    const logged = JSON.stringify(error.mock.calls)
    expect(logged).not.toContain('ada@example.test')
    expect(logged).not.toContain('123456')
  })
})

describe('without the email settings', () => {
  it.each(['RESEND_API_KEY', 'EMAIL_FROM'] as const)(
    'is off, and sends nothing, without %s',
    async (name) => {
      env[name] = ''
      expect(emailIsOn()).toBe(false)
      expect(await sendEmail(EMAIL)).toBe(false)
      expect(send).not.toHaveBeenCalled()
    },
  )

  it('is on with both', () => {
    expect(emailIsOn()).toBe(true)
  })
})

describe('the fake provider of the browser tests', () => {
  beforeEach(() => void send.mockImplementation(async () => answer(200)))

  it('is used on loopback', async () => {
    vi.stubEnv('E2E_RESEND_ROOT', 'http://127.0.0.1:4711/')
    await sendEmail(EMAIL)
    expect(send.mock.calls[0]![0]).toBe('http://127.0.0.1:4711/emails')
  })

  it('is never used in production, or anywhere else', async () => {
    vi.stubEnv('E2E_RESEND_ROOT', 'https://elsewhere.example.test/')
    await sendEmail(EMAIL)
    vi.stubEnv('E2E_RESEND_ROOT', 'http://127.0.0.1:4711/')
    vi.stubEnv('NODE_ENV', 'production')
    await sendEmail(EMAIL)
    expect(send.mock.calls.map(([url]) => url)).toEqual([
      'https://api.resend.com/emails',
      'https://api.resend.com/emails',
    ])
  })
})
