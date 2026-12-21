// The owner's "Your days" views (cybond-specs#34), as pure data: the year
// heatmap and the life-in-weeks grid. No server dependencies; the components
// in src/components/day-ratings/ only draw what these return.
//
// Dates are local calendar dates as `YYYY-MM-DD`, handled as UTC midnights so
// no time zone or daylight-saving shift can move a day.
import {
  DAY_RATING_LABELS,
  HEATMAP_DAYS,
  MAX_DAY_RATING,
  MIN_DAY_RATING,
  daysBefore,
  isEditableDay,
  isPromptDay,
  shiftDate,
  type DayRating,
} from './day-rating'

/**
 * Average life expectancy at birth, both sexes, world, in years: UN DESA,
 * World Population Prospects 2024, Summary of Results ("Globally, life
 * expectancy at birth reached 73.3 years in 2024"). One global figure, shown
 * as "average"; no country or health inputs (cybond-specs#34). Cited from
 * memory, not re-checked against the published report.
 */
export const LIFE_EXPECTANCY_YEARS = 73.3

/**
 * Squares per life-in-weeks row. A year is 52.18 weeks, so each row is one
 * calendar year from 1 January cut into 52 weeks of seven days, and the last
 * week absorbs the year's one or two extra days (24 or 23 to 31 December).
 * Rows never drift against birthdays or New Year, at the cost of one slightly
 * longer square a year.
 */
export const LIFE_WEEKS_PER_ROW = 52

const DAYS_PER_WEEK = 7
const LOCALE = 'en-US'
const AVERAGE_DECIMALS = 1

/** One rated day; the shape the owner-only queries return. */
export interface RatedDay {
  readonly date: string
  readonly rating: DayRating
}

export interface RatingSummary {
  readonly ratedDays: number
  /** The mean rating, or null with nothing rated. */
  readonly average: number | null
}

const dayName = new Intl.DateTimeFormat(LOCALE, {
  weekday: 'long',
  month: 'long',
  day: 'numeric',
  year: 'numeric',
  timeZone: 'UTC',
})
const weekStartName = new Intl.DateTimeFormat(LOCALE, {
  month: 'long',
  day: 'numeric',
  year: 'numeric',
  timeZone: 'UTC',
})
const monthName = new Intl.DateTimeFormat(LOCALE, { month: 'short', timeZone: 'UTC' })
const count = new Intl.NumberFormat(LOCALE)

function utc(date: string): Date {
  return new Date(`${date}T00:00:00Z`)
}

/** 0 for Monday through 6 for Sunday (ISO weeks start on Monday). */
export function isoWeekday(date: string): number {
  return (utc(date).getUTCDay() + DAYS_PER_WEEK - 1) % DAYS_PER_WEEK
}

/** The Monday that starts the ISO week holding `date`. */
export function mondayOf(date: string): string {
  return shiftDate(date, -isoWeekday(date))
}

function formatAverage(average: number): string {
  return average.toFixed(AVERAGE_DECIMALS)
}

export function summarizeRatings(days: readonly RatedDay[]): RatingSummary {
  if (days.length === 0) return { ratedDays: 0, average: null }
  const total = days.reduce((sum, day) => sum + day.rating, 0)
  return { ratedDays: days.length, average: total / days.length }
}

/** "142 days rated, average 3.6", or "No days rated yet". */
export function ratingSummaryText(summary: RatingSummary): string {
  if (summary.average === null) return 'No days rated yet'
  const noun = summary.ratedDays === 1 ? 'day' : 'days'
  return `${count.format(summary.ratedDays)} ${noun} rated, average ${formatAverage(summary.average)}`
}

/** The colour bucket of an average: rounded half up, kept on the scale. */
function bucketOf(average: number): DayRating {
  return Math.min(MAX_DAY_RATING, Math.max(MIN_DAY_RATING, Math.round(average))) as DayRating
}

// ---------------------------------------------------------------- year heatmap

/**
 * A heatmap day's state, computed on read: rated; open (today or yesterday,
 * still to be rated); or missed (older, never rated). Nothing is stored for a
 * missed day.
 */
export type HeatmapDayState = 'rated' | 'open' | 'missed'

export interface HeatmapDay {
  readonly date: string
  readonly rating: DayRating | null
  readonly state: HeatmapDayState
  /**
   * The server accepts a write for this date (within `RATING_EDIT_DAYS_BACK`); older days are
   * view-only. The view still leaves today unactivatable: its own card writes it.
   */
  readonly editable: boolean
  /** The cell's accessible name: the date and its rating, "not rated yet" or "missed". */
  readonly label: string
}

export interface YearHeatmap {
  /** The Monday that starts the first column. */
  readonly from: string
  readonly today: string
  /** Seven weekday rows, Monday first, of one cell per week column; null after today. */
  readonly rows: readonly (readonly (HeatmapDay | null)[])[]
  /** Per column: the short month name where a month's first Monday falls, else null. */
  readonly months: readonly (string | null)[]
  readonly summary: RatingSummary
}

const HEATMAP_WEEKS = HEATMAP_DAYS / DAYS_PER_WEEK

/** "Tuesday, December 1, 2026": the long name of a local date. */
export function longDayName(date: string): string {
  return dayName.format(utc(date))
}

function heatmapDay(date: string, today: string, rating: DayRating | null): HeatmapDay {
  const open = isPromptDay(date, today)
  const state: HeatmapDayState = rating !== null ? 'rated' : open ? 'open' : 'missed'
  const verdict =
    rating !== null
      ? `${rating} of ${MAX_DAY_RATING}, ${DAY_RATING_LABELS[rating]}`
      : open
        ? 'not rated yet'
        : 'missed'
  return {
    date,
    rating,
    state,
    editable: isEditableDay(date, today),
    label: `${longDayName(date)}: ${verdict}`,
  }
}

/**
 * The GitHub-style year: whole ISO weeks as columns, the last one holding
 * today. It starts on a Monday at most `HEATMAP_DAYS - 1` days back, so it
 * never reaches past what `getYourDays` reads.
 */
export function buildYearHeatmap(
  today: string,
  ratings: readonly RatedDay[],
  joined: string | null = null,
): YearHeatmap {
  const from = shiftDate(mondayOf(today), -(HEATMAP_WEEKS - 1) * DAYS_PER_WEEK)
  // Days before sign-up are blank like days ahead: there was nothing to miss.
  // A rating from before `joined` (an odd clock, a back-dated account) still
  // shows: the grid starts at the earlier of the two.
  const earliestRating = ratings.reduce<string | null>(
    (earliest, day) =>
      day.date >= from && (earliest === null || day.date < earliest) ? day.date : earliest,
    null,
  )
  const signUp = joined !== null && joined > from ? joined : from
  const first = earliestRating !== null && earliestRating < signUp ? earliestRating : signUp
  const inRange = ratings.filter((day) => day.date >= first && day.date <= today)
  const byDate = new Map(inRange.map((day) => [day.date, day.rating]))

  const rows = Array.from({ length: DAYS_PER_WEEK }, (_, weekday) =>
    Array.from({ length: HEATMAP_WEEKS }, (_, column) => {
      const date = shiftDate(from, column * DAYS_PER_WEEK + weekday)
      return date > today || date < first ? null : heatmapDay(date, today, byDate.get(date) ?? null)
    }),
  )
  const months = Array.from({ length: HEATMAP_WEEKS }, (_, column) => {
    const monday = utc(shiftDate(from, column * DAYS_PER_WEEK))
    return monday.getUTCDate() <= DAYS_PER_WEEK ? monthName.format(monday) : null
  })
  return { from, today, rows, months, summary: summarizeRatings(inRange) }
}

/**
 * The days the "Rate or change an earlier day" list offers: every shown day up
 * to `RATING_EDIT_DAYS_BACK` back, rated or not, today excluded (its own card
 * asks) and yesterday excluded while it is unrated (the catch-up card asks;
 * once rated it is a normal row), most recent first. Days before sign-up are
 * not on the heatmap, so they are not here either.
 */
export function earlierDaysToRate(heatmap: YearHeatmap): readonly HeatmapDay[] {
  const yesterday = shiftDate(heatmap.today, -1)
  return heatmap.rows
    .flat()
    .filter(
      (day): day is HeatmapDay =>
        day !== null &&
        day.editable &&
        day.date !== heatmap.today &&
        !(day.date === yesterday && day.rating === null),
    )
    .sort((a, b) => (a.date < b.date ? 1 : -1))
}

/**
 * The rated days past the edit window, most recent first: each opens a
 * read-only sheet, so they get their own list beside "Rate or change an
 * earlier day" (#280), a full-height row in place of a 12 px square only.
 */
export function olderRatedDays(heatmap: YearHeatmap): readonly HeatmapDay[] {
  return heatmap.rows
    .flat()
    .filter((day): day is HeatmapDay => day !== null && !day.editable && day.rating !== null)
    .sort((a, b) => (a.date < b.date ? 1 : -1))
}

/** The drawn day on `date`, a view-only one included; null for a day the heatmap does not draw. */
export function heatmapDayOn(heatmap: YearHeatmap, date: string): HeatmapDay | null {
  return heatmap.rows.flat().find((day) => day?.date === date) ?? null
}

/** The earliest drawn day: the first column's Monday, or sign-up when later. */
export function firstShownDate(heatmap: YearHeatmap): string {
  return heatmap.rows
    .flat()
    .reduce((first, day) => (day !== null && day.date < first ? day.date : first), heatmap.today)
}

// ------------------------------------------------------------- life in weeks

export type LifeWeekState = 'rated' | 'unrated' | 'future'

export interface LifeWeek {
  readonly start: string
  readonly end: string
  /** Rated or unrated once begun (today's week included); future after today. */
  readonly state: LifeWeekState
  readonly average: number | null
  readonly bucket: DayRating | null
  readonly label: string
}

export interface LifeRow {
  /** Age at the end of the row's calendar year, from 0. */
  readonly age: number
  readonly weeks: readonly LifeWeek[]
}

export interface LifeInWeeks {
  readonly rows: readonly LifeRow[]
  readonly totalWeeks: number
  /** Weeks begun so far, today's included. */
  readonly livedWeeks: number
  readonly ratedWeeks: number
  readonly summary: RatingSummary
}

export interface LifeWeekPosition {
  readonly row: number
  readonly week: number
}

const LAST_WEEK = LIFE_WEEKS_PER_ROW - 1
const EXPECTED_WEEKS = Math.round(LIFE_EXPECTANCY_YEARS * LIFE_WEEKS_PER_ROW)

function januaryFirst(year: number): string {
  return `${String(year).padStart(4, '0')}-01-01`
}

/** Where `date` falls in a life drawn from 1 January of `birthYear`. */
export function lifeWeekOf(date: string, birthYear: number): LifeWeekPosition {
  const year = utc(date).getUTCFullYear()
  const dayOfYear = daysBefore(januaryFirst(year), date)
  return {
    row: year - birthYear,
    week: Math.min(LAST_WEEK, Math.floor(dayOfYear / DAYS_PER_WEEK)),
  }
}

/** A life week's first and last dates. */
interface LifeWeekDates {
  readonly start: string
  readonly end: string
}

function weekBounds(birthYear: number, index: number): LifeWeekDates {
  const year = birthYear + Math.floor(index / LIFE_WEEKS_PER_ROW)
  const week = index % LIFE_WEEKS_PER_ROW
  const start = shiftDate(januaryFirst(year), week * DAYS_PER_WEEK)
  const end =
    week === LAST_WEEK ? shiftDate(januaryFirst(year + 1), -1) : shiftDate(start, DAYS_PER_WEEK - 1)
  return { start, end }
}

function lifeWeek(start: string, end: string, today: string, ratings: number[]): LifeWeek {
  const named = `Week of ${weekStartName.format(utc(start))}`
  if (start > today) {
    return { start, end, state: 'future', average: null, bucket: null, label: `${named}: ahead` }
  }
  if (ratings.length === 0) {
    return {
      start,
      end,
      state: 'unrated',
      average: null,
      bucket: null,
      label: `${named}: not rated`,
    }
  }
  const average = ratings.reduce((sum, r) => sum + r, 0) / ratings.length
  const bucket = bucketOf(average)
  return {
    start,
    end,
    state: 'rated',
    average,
    bucket,
    label: `${named}: average ${formatAverage(average)}, ${DAY_RATING_LABELS[bucket]}`,
  }
}

/**
 * One square per week from 1 January of `birthYear` to the average life
 * expectancy (or to today's week, for anyone who has outlived it). Lived
 * weeks carry their average rating; weeks after today are "future".
 */
export function buildLifeInWeeks(
  birthYear: number,
  today: string,
  ratings: readonly RatedDay[],
): LifeInWeeks {
  const now = lifeWeekOf(today, birthYear)
  const livedWeeks = now.row * LIFE_WEEKS_PER_ROW + now.week + 1
  const totalWeeks = Math.max(EXPECTED_WEEKS, livedWeeks)

  const lived = ratings.filter((day) => day.date >= januaryFirst(birthYear) && day.date <= today)
  const byWeek = new Map<number, number[]>()
  for (const day of lived) {
    const { row, week } = lifeWeekOf(day.date, birthYear)
    const index = row * LIFE_WEEKS_PER_ROW + week
    byWeek.set(index, [...(byWeek.get(index) ?? []), day.rating])
  }

  const weeks = Array.from({ length: totalWeeks }, (_, index) => {
    const { start, end } = weekBounds(birthYear, index)
    return lifeWeek(start, end, today, byWeek.get(index) ?? [])
  })
  const rows = Array.from({ length: Math.ceil(totalWeeks / LIFE_WEEKS_PER_ROW) }, (_, age) => ({
    age,
    weeks: weeks.slice(age * LIFE_WEEKS_PER_ROW, (age + 1) * LIFE_WEEKS_PER_ROW),
  }))
  return {
    rows,
    totalWeeks,
    livedWeeks,
    ratedWeeks: byWeek.size,
    summary: summarizeRatings(lived),
  }
}

/**
 * "Week 1,921 of 3,812 in an average life of 73.3 years. 142 days rated,
 * average 3.6." Past the average, the week stands alone.
 */
export function lifeSummaryText(life: LifeInWeeks): string {
  const week = `Week ${count.format(life.livedWeeks)}`
  const place =
    life.livedWeeks > EXPECTED_WEEKS
      ? `${week}, past the average life of ${LIFE_EXPECTANCY_YEARS} years.`
      : `${week} of ${count.format(EXPECTED_WEEKS)} in an average life of ${LIFE_EXPECTANCY_YEARS} years.`
  return `${place} ${ratingSummaryText(life.summary)}.`
}
