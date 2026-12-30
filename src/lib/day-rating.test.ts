import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  DAY_RATINGS,
  DAY_RATING_LABELS,
  FUTURE_DATE_ERROR,
  HEATMAP_DAYS,
  MAX_DAY_NOTE_LENGTH,
  MAX_BIRTH_AGE,
  MIN_BIRTH_AGE,
  NOTE_NUL_ERROR,
  NOTE_SURROGATE_ERROR,
  PROMPT_WINDOW_DAYS,
  RATING_EDIT_DAYS_BACK,
  STALE_DATE_ERROR,
  birthYearBounds,
  birthYearSchema,
  clearDayRatingSchema,
  dayNoteSchema,
  holdsDayNote,
  dayRatingDateError,
  daysBefore,
  isDayRating,
  isEditableDay,
  isPromptDay,
  parseBirthYearInput,
  setDayRatingSchema,
  shiftDate,
} from './day-rating'

const NOW = new Date('2026-12-07T12:00:00Z')

describe('the rating scale', () => {
  it('runs 1 to 5, each with a word', () => {
    expect(DAY_RATINGS).toEqual([1, 2, 3, 4, 5])
    expect(DAY_RATINGS.map((r) => DAY_RATING_LABELS[r])).toEqual([
      'Rough',
      'Hard',
      'Okay',
      'Good',
      'Great',
    ])
  })

  it.each([
    [1, true],
    [5, true],
    [0, false],
    [6, false],
    [2.5, false],
    ['3', false],
    [null, false],
  ])('isDayRating(%s) is %s', (value, expected) => {
    expect(isDayRating(value)).toBe(expected)
  })
})

describe('setDayRatingSchema', () => {
  it('accepts a YYYY-MM-DD date and a whole rating 1-5', () => {
    expect(setDayRatingSchema.parse({ date: '2026-12-07', rating: 4 })).toEqual({
      date: '2026-12-07',
      rating: 4,
    })
  })

  it.each([
    [{ date: '2026-12-07', rating: 0 }],
    [{ date: '2026-12-07', rating: 6 }],
    [{ date: '2026-12-07', rating: 3.5 }],
    [{ date: '2026-12-07', rating: '3' }],
    [{ date: '2026-12-07' }],
    [{ rating: 3 }],
    [{ date: '2026-13-01', rating: 3 }],
    [{ date: '2026-02-30', rating: 3 }],
    [{ date: '07/12/2026', rating: 3 }],
    [{ date: '2026-12-07T00:00:00Z', rating: 3 }],
    // Identity comes from auth(), never the payload.
    [{ date: '2026-12-07', rating: 3, userId: 'someone-else' }],
  ])('rejects %j', (input) => {
    expect(setDayRatingSchema.safeParse(input).success).toBe(false)
  })
})

describe('setDayRatingSchema note', () => {
  const base = { date: '2026-12-07', rating: 4 }

  it('leaves the note out when the input has none, so a rating tap never touches it', () => {
    expect('note' in setDayRatingSchema.parse(base)).toBe(false)
  })

  it('trims the note', () => {
    expect(setDayRatingSchema.parse({ ...base, note: '  a long walk\n' }).note).toBe('a long walk')
  })

  it.each([[''], ['   \n '], [null]])('reads %j as null, which clears the note', (note) => {
    expect(setDayRatingSchema.parse({ ...base, note }).note).toBeNull()
  })

  it('caps the note at MAX_DAY_NOTE_LENGTH after trimming', () => {
    const longest = 'a'.repeat(MAX_DAY_NOTE_LENGTH)
    expect(setDayRatingSchema.parse({ ...base, note: ` ${longest} ` }).note).toBe(longest)
    expect(setDayRatingSchema.safeParse({ ...base, note: `${longest}a` }).success).toBe(false)
  })

  it('refuses a null character (Postgres text cannot hold one) as a plain validation error', () => {
    const result = setDayRatingSchema.safeParse({ ...base, note: 'slept\u0000well' })
    expect(result.success).toBe(false)
    expect(z.flattenError(result.error!).fieldErrors.note).toEqual([NOTE_NUL_ERROR])
    expect(dayNoteSchema.safeParse('\u0000').success).toBe(false)
    expect(dayNoteSchema.parse('tabs\tand\nlines are fine')).toBe('tabs\tand\nlines are fine')
  })

  it.each([['\u200B'], [' \u200B\u200C\u200D\u2060\uFEFF '], ['\u200B \n\u200B']])(
    'reads a note of only zero-width characters (%j) as null, which clears the note',
    (note) => {
      expect(setDayRatingSchema.parse({ ...base, note }).note).toBeNull()
    },
  )

  it('keeps a note that has text beside its zero-width characters, characters untouched', () => {
    expect(dayNoteSchema.parse('\u200Ba\u200D')).toBe('\u200Ba\u200D')
    expect(dayNoteSchema.parse('family 👨\u200D👩')).toBe('family 👨\u200D👩')
  })

  it.each([['\uD800'], ['a\uDC00b'], ['x\uDBFF'], ['\uDC00\uD800']])(
    'refuses a lone surrogate (%j) as a plain validation error',
    (note) => {
      const result = dayNoteSchema.safeParse(note)
      expect(result.success).toBe(false)
      expect(z.flattenError(result.error!).formErrors).toEqual([NOTE_SURROGATE_ERROR])
    },
  )

  it('accepts a well-formed surrogate pair', () => {
    expect(dayNoteSchema.parse('great 😀')).toBe('great 😀')
  })

  it('says how long a note may be when it is over the cap', () => {
    const result = dayNoteSchema.safeParse('a'.repeat(MAX_DAY_NOTE_LENGTH + 1))
    expect(z.flattenError(result.error!).formErrors).toEqual([
      `Keep the note to ${MAX_DAY_NOTE_LENGTH} characters or fewer`,
    ])
  })

  it('refuses a note that is not text', () => {
    expect(setDayRatingSchema.safeParse({ ...base, note: 7 }).success).toBe(false)
    expect(setDayRatingSchema.safeParse({ ...base, note: ['a'] }).success).toBe(false)
  })
})

// #268: a note save from a tab that may be stale names the rating it saw, and
// the write then applies only while the day still holds that rating.
describe('setDayRatingSchema expectedRating', () => {
  const base = { date: '2026-12-07', rating: 4 }

  it('is left out when the input has none', () => {
    expect('expectedRating' in setDayRatingSchema.parse(base)).toBe(false)
  })

  it('takes a whole rating 1-5', () => {
    expect(setDayRatingSchema.parse({ ...base, expectedRating: 3 }).expectedRating).toBe(3)
  })

  it.each([[0], [6], [2.5], ['3'], [null]])('refuses %j', (expectedRating) => {
    expect(setDayRatingSchema.safeParse({ ...base, expectedRating }).success).toBe(false)
  })
})

describe('setDayRatingSchema noteFrom and noteSent', () => {
  const base = { date: '2026-12-07', rating: 3, note: 'new', expectedRating: 3 }

  it('reads both through the note rule', () => {
    expect(setDayRatingSchema.parse({ ...base, noteFrom: ' old ', noteSent: ' ' })).toEqual({
      ...base,
      noteFrom: 'old',
      noteSent: null,
    })
    expect('noteFrom' in setDayRatingSchema.parse(base)).toBe(false)
  })

  it.each([
    [{ date: base.date, rating: 3, expectedRating: 3, noteFrom: null }],
    [{ date: base.date, rating: 3, note: 'new', noteFrom: null }],
    [{ ...base, noteSent: 'a' }],
    [{ ...base, noteFrom: 'a'.repeat(MAX_DAY_NOTE_LENGTH + 1) }],
  ])('refuses a started-from note without its write: %j', (input) => {
    expect(setDayRatingSchema.safeParse(input).success).toBe(false)
  })
})

describe('holdsDayNote', () => {
  it.each([
    ['a', 'a', true],
    ['other\na', 'a', true],
    ['data', 'a', false],
    [null, 'a', false],
    [null, null, true],
    ['other', null, false],
  ])('%j holds %j: %s', (stored, typed, held) => {
    expect(holdsDayNote(stored, typed)).toBe(held)
  })
})

describe('clearDayRatingSchema', () => {
  it('takes only a date', () => {
    expect(clearDayRatingSchema.parse({ date: '2026-12-01' })).toEqual({ date: '2026-12-01' })
    expect(clearDayRatingSchema.safeParse({ date: '2026-12-01', rating: 3 }).success).toBe(false)
    expect(clearDayRatingSchema.safeParse({ date: 'today' }).success).toBe(false)
  })
})

describe('daysBefore', () => {
  it('counts calendar days between two local dates, across months and years', () => {
    expect(daysBefore('2026-12-07', '2026-12-07')).toBe(0)
    expect(daysBefore('2026-12-01', '2026-12-07')).toBe(6)
    expect(daysBefore('2026-12-31', '2027-01-01')).toBe(1)
    expect(daysBefore('2026-12-08', '2026-12-07')).toBe(-1)
  })

  it('ignores DST: dates are calendar days, not 24 h spans', () => {
    expect(daysBefore('2026-03-07', '2026-03-09')).toBe(2)
    expect(daysBefore('2026-10-31', '2026-11-02')).toBe(2)
  })
})

describe('shiftDate', () => {
  it('moves a local date by whole calendar days', () => {
    expect(shiftDate('2026-12-07', 0)).toBe('2026-12-07')
    expect(shiftDate('2026-12-07', -6)).toBe('2026-12-01')
    expect(shiftDate('2026-12-31', 1)).toBe('2027-01-01')
    expect(shiftDate('2024-03-01', -1)).toBe('2024-02-29')
    expect(shiftDate('2026-12-07', -(HEATMAP_DAYS - 1))).toBe('2025-12-02')
  })
})

describe('dayRatingDateError', () => {
  const TODAY = '2026-12-07'

  it('allows today and every day up to 30 days back', () => {
    expect(RATING_EDIT_DAYS_BACK).toBe(30)
    expect(dayRatingDateError(TODAY, TODAY)).toBeNull()
    expect(dayRatingDateError('2026-12-06', TODAY)).toBeNull()
    expect(dayRatingDateError('2026-11-30', TODAY)).toBeNull()
    // Day 30 back is the last one that can still be set.
    expect(dayRatingDateError('2026-11-07', TODAY)).toBeNull()
  })

  it('refuses a future date', () => {
    expect(dayRatingDateError('2026-12-08', TODAY)).toBe(FUTURE_DATE_ERROR)
  })

  it('refuses day 31 back and older', () => {
    expect(dayRatingDateError('2026-11-06', TODAY)).toBe(STALE_DATE_ERROR)
    expect(dayRatingDateError('2025-12-07', TODAY)).toBe(STALE_DATE_ERROR)
    expect(STALE_DATE_ERROR).toBe('You can only rate today and the 30 days before it')
  })
})

describe('isEditableDay', () => {
  const TODAY = '2026-12-07'

  it('is true from today back to day 30 and false for the future or day 31', () => {
    expect(isEditableDay(TODAY, TODAY)).toBe(true)
    expect(isEditableDay('2026-11-07', TODAY)).toBe(true)
    expect(isEditableDay('2026-11-06', TODAY)).toBe(false)
    expect(isEditableDay('2026-12-08', TODAY)).toBe(false)
  })
})

describe('isPromptDay', () => {
  const TODAY = '2026-12-07'

  it('offers only today and yesterday to prompts and cards', () => {
    expect(PROMPT_WINDOW_DAYS).toBe(2)
    expect(isPromptDay(TODAY, TODAY)).toBe(true)
    expect(isPromptDay('2026-12-06', TODAY)).toBe(true)
    expect(isPromptDay('2026-12-05', TODAY)).toBe(false)
    expect(isPromptDay('2026-12-08', TODAY)).toBe(false)
  })
})

describe('birth year', () => {
  it('runs from 120 to 13 years before the current year', () => {
    expect(MIN_BIRTH_AGE).toBe(13)
    expect(MAX_BIRTH_AGE).toBe(120)
    expect(birthYearBounds(NOW)).toEqual({ min: 1906, max: 2013 })
  })

  it('accepts a year in bounds and null (clears it)', () => {
    const schema = birthYearSchema(NOW)
    expect(schema.parse(1906)).toBe(1906)
    expect(schema.parse(2013)).toBe(2013)
    expect(schema.parse(null)).toBeNull()
  })

  it.each([[1905], [2014], [1990.5], ['1990'], [undefined]])('rejects %j', (value) => {
    expect(birthYearSchema(NOW).safeParse(value).success).toBe(false)
  })
})

// The Settings field holds text; Save turns it into what setBirthYear takes.
describe('parseBirthYearInput', () => {
  it.each([[''], ['   ']])('reads %j as no birth year (clears it)', (text) => {
    expect(parseBirthYearInput(text, NOW)).toEqual({ birthYear: null })
  })

  it.each([
    ['1906', 1906],
    ['2013', 2013],
    [' 1990 ', 1990],
  ])('reads %j as %i', (text, year) => {
    expect(parseBirthYearInput(text, NOW)).toEqual({ birthYear: year })
  })

  it.each([['1905'], ['2014'], ['199'], ['19900'], ['19a0'], ['-1990']])(
    'refuses %j, naming the allowed years',
    (text) => {
      expect(parseBirthYearInput(text, NOW)).toEqual({ error: 'Enter a year from 1906 to 2013.' })
    },
  )
})

describe('HEATMAP_DAYS', () => {
  it('covers 53 whole weeks, so a year always fills the grid', () => {
    const DAYS_PER_WEEK = 7
    expect(HEATMAP_DAYS).toBe(53 * DAYS_PER_WEEK)
  })
})
