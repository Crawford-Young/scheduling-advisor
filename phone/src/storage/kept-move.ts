/** The move of an event that is under way, kept so the next start can look what became of it. */
import { z } from 'zod'

import { scheduleSchema } from '@/api/contract'
import type { Move } from '@/pure/move'

import type { KeyValueStore } from './key-value'
import type { CacheMode } from './week-cache'

/** Raise when the stored shape changes: an older entry then reads as none. */
const VERSION = 1

export interface SentMove extends Move {
  /** When its request last went out. An older entry, or one not sent yet, has none. */
  readonly sentAtMs?: number | undefined
}

export interface KeptMove {
  /** Null when there is none, or it makes no sense. Rejects when the phone could not read it. */
  read(): Promise<SentMove | null>
  /** Never rejects: a move that can't be kept is still made. */
  save(move: SentMove): Promise<void>
  /** Rejects when it stays behind: the next person must not see it. */
  clear(): Promise<void>
}

export function createKeptMove(store: KeyValueStore, mode: CacheMode): KeptMove {
  const key = `cybond.move.${mode}`
  const instant = z.iso.datetime({ offset: true })
  const stored = z.object({
    version: z.literal(VERSION),
    mode: z.literal(mode),
    event: scheduleSchema.shape.events.element,
    time: z.object({ startAt: instant, endAt: instant, allDay: z.boolean() }),
    sentAtMs: z.number().optional(),
  })

  return {
    async read() {
      const text = await store.getItem(key)
      if (text === null) return null
      try {
        const { event, time, sentAtMs } = stored.parse(JSON.parse(text))
        return { event, time, sentAtMs }
      } catch {
        return null
      }
    },
    async save(move) {
      try {
        // Parsed on the way in too: only what can be read back is kept.
        const entry = stored.parse({ version: VERSION, mode, ...move })
        await store.setItem(key, JSON.stringify(entry))
      } catch {
        // Nothing to do: only a restart in the next seconds would have needed it.
      }
    },
    clear: () => store.removeItem(key),
  }
}
