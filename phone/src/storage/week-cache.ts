/**
 * What the app loaded last, kept so it has something to show without a network. The week, the
 * profile and the habits load on their own, so each has its own entry and its own time: saving one
 * can never touch another.
 */
import { z } from 'zod'

import { habitsSchema, profileSchema, scheduleSchema } from '@/api/contract'
import type { Habits, Profile, Schedule } from '@/pure/types'

import type { KeyValueStore } from './key-value'

/** Raise when the stored shape changes: an older entry then reads as none. */
const VERSION = 1

export type CacheMode = 'live' | 'demo'

export interface KeptWeek extends Schedule {
  /** When the load that brought it began. */
  readonly askedAtMs?: number
  /** That load did not get the days before the week. */
  readonly incomplete?: boolean
}

export interface Kept<T> {
  readonly data: T
  readonly loadedAtMs: number
}

/** Null for whatever is not there or can't be read. */
export interface KeptAnswers {
  readonly week: Kept<KeptWeek> | null
  readonly profile: Kept<Profile> | null
  readonly habits: Kept<Habits> | null
}

export type KeptPart = keyof KeptAnswers

export interface WeekCache {
  /** Never rejects. */
  read(): Promise<KeptAnswers>
  /** Never rejects: what can't be kept is loaded again. */
  save(part: KeptPart, data: unknown, loadedAtMs: number): Promise<void>
  /** Rejects when anything stays behind: the next person must not see it. */
  clear(): Promise<void>
}

function keptFrom<T>(data: T | null | undefined, savedAt: string | undefined): Kept<T> | null {
  if (data === null || data === undefined || savedAt === undefined) return null
  return { data, loadedAtMs: Date.parse(savedAt) }
}

export function createWeekCache(store: KeyValueStore, mode: CacheMode): WeekCache {
  const keyOf = (part: KeptPart): string => `cybond.${part}.${mode}`
  const head = {
    version: z.literal(VERSION),
    mode: z.literal(mode),
    savedAt: z.iso.datetime(),
  }
  const stored = {
    week: z.object({
      ...head,
      week: scheduleSchema.extend({
        askedAtMs: z.number().optional(),
        incomplete: z.boolean().optional(),
      }),
      // Only the version before kept these here. Without a time, the habits came with the week.
      profile: profileSchema.nullish(),
      habits: habitsSchema.nullish(),
      habitsSavedAt: z.iso.datetime().optional(),
    }),
    profile: z.object({ ...head, profile: profileSchema }),
    habits: z.object({ ...head, habits: habitsSchema }),
  }

  async function readEntry<T>(part: KeptPart, schema: z.ZodType<T>): Promise<T | undefined> {
    try {
      const text = await store.getItem(keyOf(part))
      return text === null ? undefined : schema.safeParse(JSON.parse(text)).data
    } catch {
      return undefined
    }
  }

  return {
    async read() {
      const [week, profile, habits] = await Promise.all([
        readEntry('week', stored.week),
        readEntry('profile', stored.profile),
        readEntry('habits', stored.habits),
      ])
      return {
        week: keptFrom(week?.week, week?.savedAt),
        profile:
          keptFrom(profile?.profile, profile?.savedAt) ?? keptFrom(week?.profile, week?.savedAt),
        habits:
          keptFrom(habits?.habits, habits?.savedAt) ??
          keptFrom(week?.habits, week?.habitsSavedAt ?? week?.savedAt),
      }
    },
    async save(part, data, loadedAtMs) {
      try {
        const savedAt = new Date(loadedAtMs).toISOString()
        // Parsed on the way in too: only what can be read back is kept.
        const entry = stored[part].parse({ version: VERSION, mode, savedAt, [part]: data })
        await store.setItem(keyOf(part), JSON.stringify(entry))
      } catch {
        // Nothing to do: the screen already shows what was loaded.
      }
    },
    async clear() {
      await Promise.all(
        (['week', 'profile', 'habits'] as const).map((part) => store.removeItem(keyOf(part))),
      )
    },
  }
}
