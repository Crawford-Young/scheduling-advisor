/** The last loaded week, kept so the app has something to show without a network. */
import { z } from 'zod'

import { habitsSchema, profileSchema, scheduleSchema } from '@/api/contract'
import type { Habits, Profile, Schedule } from '@/pure/types'

import type { KeyValueStore } from './key-value'

/** Raise when the stored shape changes: an older cache then reads as none. */
const VERSION = 1

export type CacheMode = 'live' | 'demo'

export interface LoadedWeek {
  readonly week: Schedule
  /** Null when it did not load; the week is worth keeping without it. */
  readonly profile: Profile | null
  /** Null when they did not load. */
  readonly habits: Habits | null
  /** When the habits were loaded, a UTC instant; without one, they were loaded with the week. */
  readonly habitsSavedAt?: string
}

export interface CachedWeek extends LoadedWeek {
  /** When it was loaded: a UTC instant. */
  readonly savedAt: string
}

export interface WeekCache {
  /** Null when there is none that can be read. Never rejects. */
  read(): Promise<CachedWeek | null>
  /** Never rejects: a week that can't be kept is loaded again. */
  save(loaded: LoadedWeek): Promise<void>
  /** Never rejects. */
  clear(): Promise<void>
}

export function createWeekCache(
  store: KeyValueStore,
  mode: CacheMode,
  now: () => Date = () => new Date(),
): WeekCache {
  const key = `cybond.week.${mode}`
  const stored = z.object({
    version: z.literal(VERSION),
    mode: z.literal(mode),
    savedAt: z.iso.datetime(),
    week: scheduleSchema,
    profile: profileSchema.nullable(),
    habits: habitsSchema.nullable(),
    habitsSavedAt: z.iso.datetime().optional(),
  })

  return {
    async read() {
      try {
        const text = await store.getItem(key)
        if (text === null) return null
        const read = stored.safeParse(JSON.parse(text))
        if (!read.success) return null
        const { version: _version, mode: _mode, ...cached } = read.data
        return cached
      } catch {
        return null
      }
    },
    async save(loaded) {
      const value = { version: VERSION, mode, savedAt: now().toISOString(), ...loaded }
      try {
        await store.setItem(key, JSON.stringify(value))
      } catch {
        // Nothing to do: the screen already shows what was loaded.
      }
    },
    async clear() {
      try {
        await store.removeItem(key)
      } catch {
        // A cache left behind is replaced at the next save.
      }
    },
  }
}
