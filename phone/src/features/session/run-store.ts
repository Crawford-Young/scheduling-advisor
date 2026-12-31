// A running session kept on the phone, so closing the app does not lose it.
import { z } from 'zod'

import type { Dose, Plan } from '@/pure/types'
import { keepRun } from '@/storage/kept-runs'
import type { KeyValueStore } from '@/storage/key-value'
import { carriedOver, type RunState } from './run-state'

/** Raise when the stored shape changes: an older run then starts fresh. */
const VERSION = 1
const MAX_AGE_MS = 24 * 60 * 60 * 1000

const clock = z.object({
  startedAtMs: z.number(),
  pausedAtMs: z.number().nullable(),
  pausedTotalMs: z.number(),
  skippedMs: z.number(),
})

const stored = z.object({
  version: z.literal(VERSION),
  savedAtMs: z.number(),
  plan: z.string(),
  state: z.object({
    routeId: z.string().nullable(),
    doneIds: z.array(z.string()),
    openId: z.string().nullable(),
    progress: z.record(z.string(), z.object({ setsDone: z.number(), clock: clock.nullable() })),
  }),
})

type StoredRun = z.infer<typeof stored>

function doseSignature(dose: Dose): unknown {
  if (dose.kind !== 'circuit') return dose
  const parts = dose.parts.map((part) => [part.id, part.dose])
  return { ...dose, parts }
}

/** The part of a plan a run depends on: its exercises and their doses, not their words. */
export function planSignature({ routes }: Plan): string {
  return JSON.stringify(
    routes.map(({ id, items }) => [id, items.map((item) => [item.id, doseSignature(item.dose)])]),
  )
}

/** When a kept run was last written, also one of an older shape. Null when that can't be read. */
export function savedAtOf(text: string): number | null {
  try {
    return stored.shape.savedAtMs.parse((JSON.parse(text) as Partial<StoredRun>).savedAtMs)
  } catch {
    return null
  }
}

/** Null when there is none to go on with: none kept, unreadable, too old, or of another plan. */
export async function readRun(
  store: KeyValueStore,
  key: string,
  plan: Plan,
  nowMs: number,
): Promise<RunState | null> {
  try {
    const text = await store.getItem(key)
    if (text === null) return null
    const read = stored.safeParse(JSON.parse(text))
    if (!read.success) return null
    const { savedAtMs, plan: signature, state } = read.data
    // Both ways: the phone's clock may have been set back since.
    const fits = Math.abs(nowMs - savedAtMs) <= MAX_AGE_MS && signature === planSignature(plan)
    return fits ? carriedOver(state, savedAtMs, nowMs) : null
  } catch {
    return null
  }
}

/** Never rejects: the session goes on without being kept. */
export type RunSaver = (state: RunState, nowMs: number) => Promise<void>

/** Writes in the order of the changes, so an older one never ends up last. */
export function createRunSaver(store: KeyValueStore, key: string, plan: Plan): RunSaver {
  const signature = planSignature(plan)

  return (state, savedAtMs) => {
    const text = JSON.stringify({ version: VERSION, savedAtMs, plan: signature, state })
    return keepRun(store, key, text)
  }
}
