/** Running sessions kept on the phone, with a list of their keys: all of a mode can go at once. */
import { z } from 'zod'

import { createQueue } from '@/auth/queue'

import { allDone } from './all-done'
import type { KeyValueStore } from './key-value'
import type { CacheMode } from './week-cache'

const LIST_KEY = 'cybond.runs'
/** How long a session that got no check-in stays on the phone after it was last written. */
const KEPT_MS = 30 * 24 * 60 * 60 * 1000

/** A key alone, or with the time a run was first seen that doesn't say when it was written. */
const listed = z.array(
  z.union([
    z.string().transform((key) => ({ key, seenAtMs: undefined })),
    z.object({ key: z.string(), seenAtMs: z.number() }),
  ]),
)

interface ListedRun {
  readonly key: string
  readonly seenAtMs?: number | undefined
}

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

async function readList(store: KeyValueStore): Promise<readonly ListedRun[]> {
  const text = await store.getItem(LIST_KEY)
  try {
    return listed.parse(JSON.parse(text ?? '[]'))
  } catch {
    return []
  }
}

async function writeList(store: KeyValueStore, runs: readonly ListedRun[]): Promise<void> {
  if (runs.length === 0) return store.removeItem(LIST_KEY)
  const entries = runs.map((run) => (run.seenAtMs === undefined ? run.key : run))
  await store.setItem(LIST_KEY, JSON.stringify(entries))
}

/** Never rejects: the session goes on without being kept. */
export function keepRun(store: KeyValueStore, key: string, text: string): Promise<void> {
  return inTurn(async () => {
    const runs = await readList(store)
    // The list first: a run that is not on it would stay behind.
    if (!runs.some((run) => run.key === key)) await writeList(store, [...runs, { key }])
    await store.setItem(key, text)
  }).catch(() => undefined)
}

/** For when the check-in is safely saved. Never rejects: an old run is not read after a day. */
export function clearRun(store: KeyValueStore, key: string): Promise<void> {
  return inTurn(async () => {
    await store.removeItem(key)
    const runs = await readList(store)
    await writeList(
      store,
      runs.filter((run) => run.key !== key),
    )
  }).catch(() => undefined)
}

/**
 * For leaving the demo or an account. Rejects when one stays: it is still listed for the next call.
 */
export function clearRuns(store: KeyValueStore, mode: CacheMode): Promise<void> {
  return inTurn(async () => {
    const runs = await readList(store)
    const isGoing = ({ key }: ListedRun): boolean => key.startsWith(prefixOf(mode))
    await allDone(runs.filter(isGoing).map(({ key }) => store.removeItem(key)))
    await writeList(
      store,
      runs.filter((run) => !isGoing(run)),
    )
  })
}

export interface OldRunOptions {
  readonly nowMs: number
  /** When a run was last written, from its text. Null when that can't be read. */
  readonly savedAtOf: (text: string) => number | null
  /** Whether a run belongs to a check-in that is still on the phone. */
  readonly isNeeded: (key: string) => boolean
}

/** Removes the runs last written over 30 days ago. Never rejects: the next start tries again. */
export function clearOldRuns(
  store: KeyValueStore,
  mode: CacheMode,
  { nowMs, savedAtOf, isNeeded }: OldRunOptions,
): Promise<void> {
  // A time still to come says nothing about the age: the phone's clock was wrong once.
  const isKnown = (atMs: number | null | undefined): atMs is number =>
    typeof atMs === 'number' && atMs <= nowMs

  /** The run as it stays on the list, or null when it is gone. */
  async function checked(run: ListedRun): Promise<ListedRun | null> {
    if (!run.key.startsWith(prefixOf(mode)) || isNeeded(run.key)) return run
    const text = await store.getItem(run.key)
    if (text === null) return null
    const savedAtMs = savedAtOf(text)
    const sinceMs = isKnown(savedAtMs) ? savedAtMs : run.seenAtMs
    if (!isKnown(sinceMs)) return { key: run.key, seenAtMs: nowMs }
    if (nowMs - sinceMs <= KEPT_MS) return run
    await store.removeItem(run.key)
    return null
  }

  return inTurn(async () => {
    const runs = await readList(store)
    // One that can't be read or removed now stays as it is.
    const after = await Promise.all(runs.map((run) => checked(run).catch(() => run)))
    if (after.every((run, index) => run === runs[index])) return
    await writeList(
      store,
      after.filter((run) => run !== null),
    )
  }).catch(() => undefined)
}
