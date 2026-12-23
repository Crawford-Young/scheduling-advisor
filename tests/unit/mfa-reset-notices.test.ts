// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/db', async () => {
  const { fakeNeon } = await import('./support/fake-neon')
  const neon = fakeNeon()
  return { db: neon.db, neon }
})
vi.mock('@/env', () => ({
  env: { NEXT_PUBLIC_APP_URL: 'https://cybond.example', AUTH_SECRET: 'only-for-tests' },
}))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn() } }))
vi.mock('@/server/email/send', () => ({ emailIsOn: vi.fn(), sendEmail: vi.fn() }))
const sendPush = vi.hoisted(() => vi.fn())
vi.mock('@/server/services', () => ({ getNotificationService: async () => ({ sendPush }) }))

import * as database from '@/db'
import { emailIsOn, sendEmail } from '@/server/email/send'
import {
  addresseeOf,
  canReset,
  pushReset,
  sendCode,
  tellCancelled,
  tellFinished,
  warnOfReset,
} from '@/server/mfa/reset-notices'
import type { FakeNeon } from './support/fake-neon'

const { neon } = database as unknown as { neon: FakeNeon }
const TO = 'ada@example.com'
const RESET = {
  id: 'r1',
  readyAt: new Date('2026-12-26T18:30:00Z'),
  lapsesAt: new Date('2027-01-02T18:30:00Z'),
  deviceCancelAllowed: true,
}

beforeEach(() => {
  neon.reset()
  sendPush.mockReset().mockResolvedValue(undefined)
  vi.mocked(sendEmail).mockReset().mockResolvedValue(true)
})

it.each([
  [true, true, true],
  [true, false, false],
  [false, true, false],
])('with email on %s and the address proven %s, a reset is %s', (on, emailVerified, able) => {
  vi.mocked(emailIsOn).mockReturnValue(on)
  expect(canReset({ user: { emailVerified } } as Parameters<typeof canReset>[0])).toBe(able)
})

it('writes to the account address, in the zone of the account', async () => {
  neon.answer([{ email: TO, zone: 'Europe/Paris' }])
  expect(await addresseeOf('ada')).toEqual({ email: TO, timeZone: 'Europe/Paris' })
})

describe('a code', () => {
  const ISSUED = { id: 'c1', code: '123456' }

  it('stands once it is on its way', async () => {
    expect(await sendCode(TO, 'reset-start', ISSUED)).toBe(true)
    expect(neon.sent).toHaveLength(0)
  })

  it('is withdrawn when the provider refuses it', async () => {
    vi.mocked(sendEmail).mockResolvedValue(false)
    neon.answer([])
    expect(await sendCode(TO, 'reset-start', ISSUED)).toBe(false)
    expect(neon.sent).toHaveLength(1)
  })
})

it('warns with a link whose secret no server is sent', async () => {
  const to = { email: TO, timeZone: 'UTC' }
  expect(await warnOfReset(to, 'r1', RESET.readyAt, 'secret')).toBe(true)
  expect(vi.mocked(sendEmail).mock.calls[0]![0].text).toContain(
    'https://cybond.example/login/cancel-reset#secret\n',
  )
})

it('tells what became of it', async () => {
  neon.answer([{ email: TO, zone: 'UTC' }])
  await tellCancelled('ada', 'r1', 'link')
  await tellFinished(TO, 'r1')
  expect(
    vi.mocked(sendEmail).mock.calls.map(([email]) => [email.to, email.idempotencyKey]),
  ).toEqual([
    [TO, 'reset-cancelled-r1'],
    [TO, 'reset-finished-r1'],
  ])
})

it('fails out loud when that did not go out', async () => {
  vi.mocked(sendEmail).mockResolvedValue(false)
  neon.answer([{ email: TO, zone: 'UTC' }])
  await expect(tellCancelled('ada', 'r1', 'link')).rejects.toThrow('did not go out')
  await expect(tellFinished(TO, 'r1')).rejects.toThrow('did not go out')
})

describe('a push', () => {
  it('goes nowhere when no device takes one', async () => {
    neon.answer([])
    await pushReset('ada', RESET, 'UTC')
    expect(sendPush).not.toHaveBeenCalled()
  })

  it('goes to every device, whichever of them fails', async () => {
    neon.answer([
      { endpoint: 'https://push.example/1', p256dh: 'p1', auth: 'a1' },
      { endpoint: 'https://push.example/2', p256dh: 'p2', auth: 'a2' },
    ])
    sendPush.mockRejectedValueOnce(new Error('gone'))
    await pushReset('ada', RESET, 'UTC')
    expect(sendPush).toHaveBeenCalledTimes(2)
    expect(sendPush.mock.calls[1]![0]).toEqual({
      endpoint: 'https://push.example/2',
      p256dh: 'p2',
      auth: 'a2',
    })
  })
})
