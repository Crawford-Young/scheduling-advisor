/** Running sessions kept on the phone, with a list of their keys: all of a mode can go at once. */
import { z } from 'zod'

import { createQueue } from '@/auth/queue'

import { allDone } from './all-done'
import type { KeyValueStore } from './key-value'
import type { CacheMode } from './week-cache'

const LIST_KEY = 'cybond.runs'
const listed = z.array(z.string())

const prefixOf = (mode: CacheMode): string => `cybond.run.${mode}.`

/**
 * Where a running session is kept. The demo makes its week anew each day with the same ids, so its
 * event's day (YYYY-MM-DD) is part of the key. An account's id goes in too once there are any.
 */
export function runKeyOf(mode: CacheMode, eventId: string, date: string | null): string {
  return `${prefixOf(mode)}${mode === 'demo' && date !== null ? `${date}.` : ''}${eventId}`
}

/** One change after the other, so that none is lost from the list. */
const inTurn = createQueue()

async function readList(store: KeyValueStore): Promise<readonly string[]> {
  const text = await store.getItem(LIST_KEY)
  try {
    return listed.parse(JSON.parse(text ?? '[]'))
  } catch {
    return []
  }
}

async function writeList(store: KeyValueStore, keys: readonly string[]): Promise<void> {
  if (keys.length === 0) await store.removeItem(LIST_KEY)
  else await store.setItem(LIST_KEY, JSON.stringify(keys))
}

/** Never rejects: the session goes on without being kept. */
export function keepRun(store: KeyValueStore, key: string, text: string): Promise<void> {
  return inTurn(async () => {
    const keys = await readList(store)
    // The list first: a run that is not on it would stay behind.
    if (!keys.includes(key)) await writeList(store, [...keys, key])
    await store.setItem(key, text)
  }).catch(() => undefined)
}

/** For when the check-in is safely saved. Never rejects: an old run is not read after a day. */
export function clearRun(store: KeyValueStore, key: string): Promise<void> {
  return inTurn(async () => {
    await store.removeItem(key)
    const keys = await readList(store)
    await writeList(
      store,
      keys.filter((other) => other !== key),
    )
  }).catch(() => undefined)
}

/**
 * For leaving the demo or an account. Rejects when one stays: it is still listed for the next call.
 */
export function clearRuns(store: KeyValueStore, mode: CacheMode): Promise<void> {
  return inTurn(async () => {
    const keys = await readList(store)
    const isGoing = (key: string): boolean => key.startsWith(prefixOf(mode))
    await allDone(keys.filter(isGoing).map((key) => store.removeItem(key)))
    await writeList(
      store,
      keys.filter((key) => !isGoing(key)),
    )
  })
}
