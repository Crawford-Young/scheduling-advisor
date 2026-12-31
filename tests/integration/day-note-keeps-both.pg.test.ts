import { beforeEach, describe, expect, it, vi } from 'vitest'

// A day note saved on its own (the page is hidden or left) against a real
// Postgres: the save names the note it started from, and one UPDATE keeps both
// texts when the day holds another note. The merge is the SQL's, so only
// revalidation is mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { eq } from 'drizzle-orm'
import { db } from '@/db'
import { dayRatings, users } from '@/db/schema'
import { MAX_DAY_NOTE_LENGTH } from '@/lib/day-rating'
import { DAY_CHANGED_ERROR, setDayRatingFor } from '@/server/core/day-ratings'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '27000000-0000-4000-8000-000000000270'
const TODAY = '2026-06-15'
const RATED = 3
const ROUNDS = 40
const EMOJI = '\u{1F600}'

async function storedNote(): Promise<string | null | undefined> {
  const [row] = await db
    .select({ note: dayRatings.note })
    .from(dayRatings)
    .where(eq(dayRatings.userId, OWNER))
  return row?.note
}

async function hold(note: string | null): Promise<void> {
  await db.delete(dayRatings).where(eq(dayRatings.userId, OWNER))
  await db.insert(dayRatings).values({ userId: OWNER, date: TODAY, rating: RATED, note })
}

function autoSave(
  note: string | null,
  noteFrom: string | null,
  noteSent?: string,
): ReturnType<typeof setDayRatingFor> {
  const input = { date: TODAY, rating: RATED, expectedRating: RATED, note, noteFrom }
  return setDayRatingFor(OWNER, noteSent === undefined ? input : { ...input, noteSent }, TODAY)
}

describe('an automatic day note save on Postgres', () => {
  beforeEach(async () => {
    await resetDatabase()
    await db.insert(users).values({ id: OWNER, email: 'keeps-both@example.com' })
  })

  const full = 'a'.repeat(MAX_DAY_NOTE_LENGTH - 5)
  // UTF-16 units: each emoji is two, though Postgres counts it as one character.
  const fullEmoji = EMOJI.repeat((MAX_DAY_NOTE_LENGTH - 6) / 2) + 'a'
  it.each([
    ['the note it started from is replaced', 'old', 'new', 'old', undefined, 'new'],
    ['no note takes the text', null, 'new', null, undefined, 'new'],
    ['a note cleared elsewhere takes the text', null, 'new', 'old', undefined, 'new'],
    [
      'another note is kept, the text on a new line',
      'other',
      'new',
      'old',
      undefined,
      'other\nnew',
    ],
    ['the same text again is no second copy', 'new', 'new', 'old', undefined, 'new'],
    ['a merge sent again is no second copy', 'other\nnew', 'new', 'old', undefined, 'other\nnew'],
    ['a longer text replaces the one it follows', 'a', 'ab', 'old', 'a', 'ab'],
    ['also at the end of a merged note', 'other\na', 'ab', 'old', 'a', 'other\nab'],
    ['also with an emoji before the end', `${EMOJI}\na`, 'ab', 'old', 'a', `${EMOJI}\nab`],
    ['a line that only ends alike is not its own', 'data', 'ab', 'old', 'a', 'data\nab'],
    ['wildcards are plain text', 'other', '100%_', 'old', '%', 'other\n100%_'],
    ['an emptied note clears its own start', 'old', null, 'old', undefined, null],
    ['an emptied note clears the text this page sent before it', 'a', null, 'old', 'a', null],
    ['an emptied note never clears another', 'other', null, 'old', undefined, 'other'],
    ['nor another one after its own text was sent', 'other', null, 'old', 'a', 'other'],
    ['nor one its own text was added to', 'other\na', null, 'old', 'a', 'other\na'],
    ['exactly at the limit', full, 'bcde', 'old', undefined, `${full}\nbcde`],
    ['one over the limit writes nothing', full, 'bcdef', 'old', undefined, full],
    ['emoji exactly at the limit', fullEmoji, 'bcde', 'old', undefined, `${fullEmoji}\nbcde`],
    ['emoji one over the limit', fullEmoji, 'bcdef', 'old', undefined, fullEmoji],
    ['a follower at the limit', `${full}\nb`, 'bcde', 'old', 'b', `${full}\nbcde`],
    ['a follower one over the limit', `${full}\nb`, 'bcdef', 'old', 'b', `${full}\nb`],
  ])('%s', async (_name, stored, typed, from, sent, expected) => {
    await hold(stored)
    expect(await autoSave(typed, from, sent)).toEqual({
      data: { date: TODAY, rating: RATED, note: expected },
    })
    expect(await storedNote()).toBe(expected)
    expect((expected ?? '').length).toBeLessThanOrEqual(MAX_DAY_NOTE_LENGTH)
  })

  it('two devices saving at once keep both texts, every time', async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      await hold('old')
      await Promise.all([autoSave('from a', 'old'), autoSave('from b', 'old')])
      expect(['from a\nfrom b', 'from b\nfrom a']).toContain(await storedNote())
    }
  })

  it('a rating changed elsewhere, or a cleared day, still refuses it', async () => {
    await hold('old')
    await db
      .update(dayRatings)
      .set({ rating: RATED + 1 })
      .where(eq(dayRatings.userId, OWNER))
    expect(await autoSave('new', 'old')).toEqual({ error: DAY_CHANGED_ERROR })
    expect(await storedNote()).toBe('old')
    await db.delete(dayRatings).where(eq(dayRatings.userId, OWNER))
    expect(await autoSave('new', 'old')).toEqual({ error: DAY_CHANGED_ERROR })
    expect(await storedNote()).toBeUndefined()
  })

  it('a press (no started-from note) replaces, and its answer holds no note', async () => {
    await hold('other')
    const press = { date: TODAY, rating: RATED, expectedRating: RATED, note: 'mine' }
    expect(await setDayRatingFor(OWNER, press, TODAY)).toEqual({
      data: { date: TODAY, rating: RATED },
    })
    expect(await storedNote()).toBe('mine')
  })
})
