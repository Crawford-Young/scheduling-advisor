import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/rate-limit-guard', () => ({ checkRateLimit: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn() } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/server/site-blocking/store', () => ({
  insertSiteRule: vi.fn(),
  changeSiteRule: vi.fn(),
  deleteSiteRule: vi.fn(),
}))

import { revalidatePath } from 'next/cache'
import { auth } from '@/auth'
import { logger } from '@/lib/logger'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import {
  SITE_CAP_ERROR,
  SITE_DUPLICATE_ERROR,
  SITE_INVALID_ERROR,
  SITE_OWN_ERROR,
} from '@/lib/site-blocking'
import { changeSiteRule, deleteSiteRule, insertSiteRule } from '@/server/site-blocking/store'
import { addSiteRule, removeSiteRule, updateSiteRule } from './site-blocking'

const USER = 'user-1'
const ID = '3b0f1f0e-1d56-4c6e-9d4c-2f8f8f6f0a11'
const RULE = { id: ID, domain: 'example.com', titles: ['Gym'] }
const TYPED = { site: 'https://www.Example.com/watch', titles: [' Gym '] }

const store = {
  insert: vi.mocked(insertSiteRule),
  change: vi.mocked(changeSiteRule),
  remove: vi.mocked(deleteSiteRule),
}

function signIn(user: { id?: string } | null): void {
  // auth()'s type is its middleware overload; only the session answer matters here.
  vi.mocked(auth).mockResolvedValue((user && { user }) as never)
}

beforeEach(() => {
  vi.resetAllMocks()
  signIn({ id: USER })
  vi.mocked(checkRateLimit).mockResolvedValue('ok')
})

const ACTIONS = [
  ['addSiteRule', () => addSiteRule(TYPED)],
  ['updateSiteRule', () => updateSiteRule({ id: ID, ...TYPED })],
  ['removeSiteRule', () => removeSiteRule({ id: ID })],
] as const

function expectNothingSaved(): void {
  for (const call of Object.values(store)) expect(call).not.toHaveBeenCalled()
  expect(revalidatePath).not.toHaveBeenCalled()
}

describe.each(ACTIONS)('%s', (_name, run) => {
  it.each([null, {}])('refuses a caller who is not signed in (%j)', async (user) => {
    signIn(user)
    expect(await run()).toEqual({ error: 'Unauthorized', code: 'unauthorized' })
    expectNothingSaved()
  })

  it('refuses a caller over the limit, by their own id', async () => {
    vi.mocked(checkRateLimit).mockResolvedValue('limited')
    expect(await run()).toEqual({ error: 'Too many requests', code: 'rate_limited' })
    expect(checkRateLimit).toHaveBeenCalledWith(USER)
    expectNothingSaved()
  })

  it('goes on when the limiter is out', async () => {
    vi.mocked(checkRateLimit).mockResolvedValue('unavailable')
    store.insert.mockResolvedValue(RULE)
    store.change.mockResolvedValue(RULE)
    expect(await run()).toHaveProperty('data')
  })

  it('answers failed when the store throws', async () => {
    const fault = new Error('down')
    for (const call of Object.values(store)) call.mockRejectedValue(fault)
    expect(await run()).toMatchObject({ code: 'failed' })
    expect(logger.error).toHaveBeenCalledWith({ error: fault }, expect.stringMatching(/ failed$/))
    expect(revalidatePath).not.toHaveBeenCalled()
  })
})

describe('addSiteRule', () => {
  it('saves the cleaned site and titles for the session user', async () => {
    store.insert.mockResolvedValue(RULE)
    expect(await addSiteRule(TYPED)).toEqual({ data: RULE })
    expect(store.insert).toHaveBeenCalledWith(USER, 'example.com', ['Gym'])
    expect(revalidatePath).toHaveBeenCalledWith('/settings')
  })

  it.each([
    ['duplicate', SITE_DUPLICATE_ERROR],
    ['cap', SITE_CAP_ERROR],
  ] as const)('says %s', async (code, error) => {
    store.insert.mockResolvedValue(code)
    expect(await addSiteRule(TYPED)).toEqual({ error, code })
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it.each([
    ['a site that is no domain', { site: 'localhost', titles: [] }, SITE_INVALID_ERROR],
    ['Cybond itself', { site: 'cybond.crawfordyoung.dev', titles: [] }, SITE_OWN_ERROR],
  ])('refuses %s', async (_name, input, error) => {
    expect(await addSiteRule(input)).toEqual({ error, code: 'invalid' })
    expectNothingSaved()
  })

  it.each([null, 'example.com', {}, { ...TYPED, userId: 'user-2' }])(
    'refuses a shape it does not know (%j)',
    async (input) => {
      expect(await addSiteRule(input)).toMatchObject({ code: 'invalid' })
      expectNothingSaved()
    },
  )
})

describe('updateSiteRule', () => {
  it('changes the session user’s rule', async () => {
    store.change.mockResolvedValue(RULE)
    expect(await updateSiteRule({ id: ID, ...TYPED })).toEqual({ data: RULE })
    expect(store.change).toHaveBeenCalledWith(USER, ID, 'example.com', ['Gym'])
    expect(revalidatePath).toHaveBeenCalledWith('/settings')
  })

  it('says duplicate when another of their rules has the site', async () => {
    store.change.mockResolvedValue('duplicate')
    expect(await updateSiteRule({ id: ID, ...TYPED })).toEqual({
      error: SITE_DUPLICATE_ERROR,
      code: 'duplicate',
    })
  })

  it('says not_found for a rule that is not theirs, or gone', async () => {
    store.change.mockResolvedValue('not_found')
    expect(await updateSiteRule({ id: ID, ...TYPED })).toEqual({
      error: 'This site is no longer on your list',
      code: 'not_found',
    })
  })

  it('refuses an id that is no uuid, and an extra key', async () => {
    expect(await updateSiteRule({ id: 'x', ...TYPED })).toMatchObject({ code: 'invalid' })
    expect(await updateSiteRule({ id: ID, ...TYPED, userId: 'x' })).toMatchObject({
      code: 'invalid',
    })
    expectNothingSaved()
  })
})

describe('removeSiteRule', () => {
  it('removes the session user’s rule', async () => {
    expect(await removeSiteRule({ id: ID })).toEqual({ data: { id: ID } })
    expect(store.remove).toHaveBeenCalledWith(USER, ID)
    expect(revalidatePath).toHaveBeenCalledWith('/settings')
  })

  it('refuses an id that is no uuid, and an extra key', async () => {
    expect(await removeSiteRule({ id: 'x' })).toMatchObject({ code: 'invalid' })
    expect(await removeSiteRule({ id: ID, userId: 'x' })).toMatchObject({ code: 'invalid' })
    expectNothingSaved()
  })
})

it('exports only async functions, none taking a user id', () => {
  const source = readFileSync(join(process.cwd(), 'src/server/actions/site-blocking.ts'), 'utf8')
  const exported = source.match(/^export .*$/gm) ?? []
  expect(exported).toHaveLength(3)
  for (const line of exported) expect(line).toMatch(/^export async function \w+\(input: unknown\)/)
})
