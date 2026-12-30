import { createBreakableStore } from './testing'
import { createTokenStore, TOKENS_KEY } from './token-store'

const TOKENS = { accessToken: 'a', refreshToken: 'r', expiresAt: 5 }

it('keeps the tokens as one item, and clears them', async () => {
  const items = createBreakableStore()
  const store = createTokenStore(items)
  expect(await store.read()).toEqual({ kind: 'none' })
  expect(await store.save(TOKENS)).toBe(true)
  expect([...items.entries.keys()]).toEqual([TOKENS_KEY])
  expect(await createTokenStore(items).read()).toEqual({ kind: 'tokens', tokens: TOKENS })
  expect(await store.clear()).toBe(true)
  expect(await store.read()).toEqual({ kind: 'none' })
})

it('tells a read that fails from nothing stored', async () => {
  const items = createBreakableStore()
  const store = createTokenStore(items)
  await store.save(TOKENS)
  items.locked = true
  expect(await store.read()).toEqual({ kind: 'unreadable' })
  expect(await store.save(TOKENS)).toBe(false)
  expect(await store.clear()).toBe(false)
  items.locked = false
  expect(await store.read()).toEqual({ kind: 'tokens', tokens: TOKENS })
})

it.each([
  '{',
  'null',
  '{"version":2}',
  JSON.stringify({ version: 1, ...TOKENS, refreshToken: '' }),
])('reads %s as nothing stored', async (text) => {
  const items = createBreakableStore()
  items.entries.set(TOKENS_KEY, text)
  expect(await createTokenStore(items).read()).toEqual({ kind: 'none' })
})
