import { createAttempts } from './attempts'
import { createBreakableStore, createTestCrypto, sha256 } from './testing'

const START = Date.parse('2027-01-05T18:00:00.000Z')
const TEN_MINUTES = 600_000

function setup() {
  const items = createBreakableStore()
  const clock = { now: START }
  const crypto = createTestCrypto()
  const open = () => createAttempts({ items, crypto, now: () => clock.now })
  return { items, clock, open, attempts: open() }
}

it('starts with a state and the challenge of a verifier only the phone knows', async () => {
  const { attempts, items } = setup()
  const { state, challenge } = await attempts.begin()
  expect(state).toMatch(/^[0-9a-f]{64}$/)
  const claim = await attempts.claim(state)
  if (claim.kind !== 'claimed') throw new Error('not claimed')
  expect(claim.verifier).toMatch(/^[0-9a-f]{64}$/)
  expect(claim.verifier).not.toBe(state)
  expect(challenge).toBe(sha256(claim.verifier, 'base64url'))
  expect(items.entries.size).toBe(0)
})

it('is claimed once, whoever comes first', async () => {
  const { attempts } = setup()
  const { state } = await attempts.begin()
  const claims = await Promise.all([attempts.claim(state), attempts.claim(state)])
  expect(claims.map(({ kind }) => kind)).toEqual(['claimed', 'none'])
})

it('survives the app being closed', async () => {
  const { attempts, open } = setup()
  const { state } = await attempts.begin()
  expect(await open().claim(state)).toMatchObject({ kind: 'claimed' })
})

it.each(['someone-elses', null])('is not used up by the state %p', async (state) => {
  const { attempts } = setup()
  const own = await attempts.begin()
  expect(await attempts.claim(state)).toEqual({ kind: 'other_state' })
  expect(await attempts.claim(own.state)).toMatchObject({ kind: 'claimed' })
})

it('is replaced by the next one', async () => {
  const { attempts } = setup()
  const first = await attempts.begin()
  const second = await attempts.begin()
  expect(await attempts.claim(first.state)).toEqual({ kind: 'other_state' })
  expect(await attempts.claim(second.state)).toMatchObject({ kind: 'claimed' })
})

it('lasts ten minutes', async () => {
  const { attempts, clock, items } = setup()
  const first = await attempts.begin()
  clock.now += TEN_MINUTES
  expect(await attempts.claim(first.state)).toMatchObject({ kind: 'claimed' })
  const second = await attempts.begin()
  clock.now += TEN_MINUTES + 1
  expect(await attempts.claim(second.state)).toEqual({ kind: 'expired' })
  expect(items.entries.size).toBe(0)
})

it('removes one that is too old, whoever asks, and does not take a foreign link for it', async () => {
  const { attempts, clock, items } = setup()
  await attempts.begin()
  clock.now += TEN_MINUTES + 1
  expect(await attempts.claim('foreign')).toEqual({ kind: 'none' })
  expect(items.entries.size).toBe(0)
})

it('does not outlive a clock that was set back', async () => {
  const { attempts, clock } = setup()
  const { state } = await attempts.begin()
  clock.now -= 1
  expect(await attempts.claim(state)).toEqual({ kind: 'expired' })
})

it('uses the clock of the phone by default', async () => {
  const attempts = createAttempts({ items: createBreakableStore(), crypto: createTestCrypto() })
  const { state } = await attempts.begin()
  expect(await attempts.claim(state)).toMatchObject({ kind: 'claimed' })
})

it('is not handed out while it cannot be removed', async () => {
  const { attempts, items } = setup()
  const { state } = await attempts.begin()
  const remove = items.removeItem
  items.removeItem = () => Promise.reject(new Error('locked'))
  expect(await attempts.claim(state)).toEqual({ kind: 'unreadable' })
  items.removeItem = remove
  expect(await attempts.claim(state)).toMatchObject({ kind: 'claimed' })
})

it('tells a locked keychain from no attempt', async () => {
  const { attempts, items } = setup()
  expect(await attempts.claim('s')).toEqual({ kind: 'none' })
  items.locked = true
  expect(await attempts.claim('s')).toEqual({ kind: 'unreadable' })
  await expect(attempts.begin()).rejects.toThrow()
  await expect(attempts.clear()).resolves.toBeUndefined()
})

it('reads something foreign as no attempt', async () => {
  const { attempts, items } = setup()
  const { state } = await attempts.begin()
  const [key] = [...items.entries.keys()]
  items.entries.set(key!, '{')
  expect(await attempts.claim(state)).toEqual({ kind: 'none' })
})

it('can be dropped', async () => {
  const { attempts } = setup()
  const { state } = await attempts.begin()
  await attempts.clear()
  expect(await attempts.claim(state)).toEqual({ kind: 'none' })
})
